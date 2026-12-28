//! Fuzz target for relayer quorum and signature verification in
//! `fund_c_address_crosschain` (#1276).
//!
//! Each case registers 1–5 relayers, sets a threshold, and submits a random
//! signature set: registered and unregistered signers, duplicates, any order,
//! and valid, stale (other payload), corrupted or key-swapped signatures. A
//! model of the contract's loop predicts the outcome:
//!
//! 1. signatures are checked in order; the first unregistered signer fails
//!    with `NotRelayer`, the first repeated signer with
//!    `DuplicateRelayerSignature`, the first bad signature with
//!    `MetaTxInvalidSignature`;
//! 2. otherwise fewer distinct signers than the threshold is `BelowThreshold`.
//!
//! The test asserts the exact error, that a rejected set moves no funds and
//! leaves the event unprocessed, and that an accepted set pays the target once
//! and is then rejected as a replay.
//!
//! **Seed corpus:** `test_fixtures/relayer_quorum_fuzz_corpus.txt`, replayed on
//! every run before the random cases. **Nightly:** `.github/workflows/nightly-tests.yml`
//! runs this module with `PROPTEST_CASES` raised, under a time limit.

extern crate std;

use crate::{BridgeError, OnboardingBridge, OnboardingBridgeClient, RelayerSig};
use ed25519_dalek::{Signer as _, SigningKey};
use proptest::prelude::*;
use soroban_sdk::{testutils::Address as _, token, Address, Bytes, BytesN, Env, Vec};

const RESERVE: i128 = 1_000_000;
const AMOUNT: i128 = 10_000;
const CHAIN_ID: u32 = 7;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Signer {
    Relayer(u8),
    Outsider(u8),
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Valid,
    Stale,
    Flipped,
    Swapped,
}

#[derive(Clone, Debug)]
struct Case {
    relayers: u8,
    threshold: u32,
    sigs: std::vec::Vec<(Signer, Kind)>,
}

fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

fn relayer_key(i: u8) -> SigningKey {
    key(10 + i)
}

fn outsider_key(i: u8) -> SigningKey {
    key(200 + i)
}

fn payload_hash(env: &Env, bridge: &Address, tx_hash: &BytesN<32>, target: &Address, asset: &Address, amount: i128) -> [u8; 32] {
    let strkey_hash = |address: &Address| -> Bytes {
        let strkey = address.to_string();
        let mut buf = [0u8; 64];
        let len = strkey.len() as usize;
        strkey.copy_into_slice(&mut buf[..len]);
        env.crypto().sha256(&Bytes::from_slice(env, &buf[..len])).into()
    };
    let tx_hash_bytes: Bytes = tx_hash.clone().into();
    let mut nonce_pre = Bytes::new(env);
    nonce_pre.extend_from_array(&CHAIN_ID.to_be_bytes());
    nonce_pre.append(&tx_hash_bytes);
    let nonce: Bytes = env.crypto().sha256(&nonce_pre).into();

    let mut payload = Bytes::new(env);
    payload.extend_from_slice(b"onboarding_bridge_crosschain_v2");
    let network_id: Bytes = env.ledger().network_id().into();
    payload.append(&network_id);
    payload.append(&strkey_hash(bridge));
    payload.extend_from_array(&CHAIN_ID.to_be_bytes());
    payload.append(&tx_hash_bytes);
    payload.append(&strkey_hash(target));
    payload.append(&strkey_hash(asset));
    payload.extend_from_array(&amount.to_be_bytes());
    payload.append(&nonce);
    env.crypto().sha256(&payload).to_array()
}

/// What the contract should return for this signature set.
fn expected(case: &Case) -> Result<(), BridgeError> {
    let mut seen: std::vec::Vec<u8> = std::vec::Vec::new();
    for (signer, kind) in &case.sigs {
        let Signer::Relayer(i) = *signer else {
            return Err(BridgeError::NotRelayer);
        };
        if seen.contains(&i) {
            return Err(BridgeError::DuplicateRelayerSignature);
        }
        seen.push(i);
        if *kind != Kind::Valid {
            return Err(BridgeError::MetaTxInvalidSignature);
        }
    }
    if (seen.len() as u32) < case.threshold {
        return Err(BridgeError::BelowThreshold);
    }
    Ok(())
}

fn run(case: &Case) {
    let env = Env::default();
    env.mock_all_auths();
    let bridge_id = env.register(OnboardingBridge, ());
    let bridge = OnboardingBridgeClient::new(&env, &bridge_id);
    let admin = Address::generate(&env);
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    bridge.initialize(&admin, &Address::generate(&env), &100u32, &None);
    bridge.add_asset(&asset, &None);
    bridge.set_crosschain_max_per_event(&asset, &RESERVE, &None);
    bridge.set_crosschain_daily_limit(&asset, &RESERVE, &None);
    token::StellarAssetClient::new(&env, &asset).mint(&admin, &RESERVE);
    bridge.fund_crosschain_reserve(&asset, &RESERVE, &None);
    for i in 0..case.relayers {
        bridge.add_relayer(&BytesN::from_array(&env, relayer_key(i).verifying_key().as_bytes()), &None);
    }
    bridge.set_relayer_threshold(&case.threshold, &None);

    let target = Address::generate(&env);
    let tx_hash = BytesN::from_array(&env, &[0x5a; 32]);
    let real = payload_hash(&env, &bridge_id, &tx_hash, &target, &asset, AMOUNT);
    let stale = payload_hash(&env, &bridge_id, &tx_hash, &target, &asset, AMOUNT + 1);

    let mut sigs: Vec<RelayerSig> = Vec::new(&env);
    for (signer, kind) in &case.sigs {
        let signing_key = match *signer {
            Signer::Relayer(i) => relayer_key(i),
            Signer::Outsider(i) => outsider_key(i),
        };
        let mut signature = match kind {
            Kind::Valid | Kind::Flipped => signing_key.sign(&real).to_bytes(),
            Kind::Stale => signing_key.sign(&stale).to_bytes(),
            Kind::Swapped => key(99).sign(&real).to_bytes(),
        };
        if *kind == Kind::Flipped {
            signature[17] ^= 0x01;
        }
        sigs.push_back(RelayerSig {
            pubkey: BytesN::from_array(&env, signing_key.verifying_key().as_bytes()),
            signature: BytesN::from_array(&env, &signature),
        });
    }

    let sac = token::Client::new(&env, &asset);
    let bridge_before = sac.balance(&bridge_id);
    let result = bridge.try_fund_c_address_crosschain(&CHAIN_ID, &tx_hash, &target, &asset, &AMOUNT, &sigs);
    match expected(case) {
        Ok(()) => {
            assert_eq!(result, Ok(Ok(())), "{case:?}");
            let net = sac.balance(&target);
            assert!(net > 0 && net <= AMOUNT, "{case:?}: target got {net}");
            assert_eq!(bridge_before - sac.balance(&bridge_id), net, "{case:?}");
            assert!(bridge.query_crosschain_processed(&CHAIN_ID, &tx_hash));
            assert_eq!(
                bridge.try_fund_c_address_crosschain(&CHAIN_ID, &tx_hash, &target, &asset, &AMOUNT, &sigs),
                Err(Ok(BridgeError::ReplayedNonce)),
                "{case:?}: an accepted set must not pay twice"
            );
            assert_eq!(sac.balance(&target), net);
        }
        Err(error) => {
            assert_eq!(result, Err(Ok(error)), "{case:?}");
            assert_eq!(sac.balance(&target), 0, "{case:?}: a rejected set moves nothing");
            assert_eq!(sac.balance(&bridge_id), bridge_before, "{case:?}");
            assert!(!bridge.query_crosschain_processed(&CHAIN_ID, &tx_hash), "{case:?}: nonce must stay unused");
        }
    }
}

fn parse(line: &str) -> Case {
    let mut parts = line.split_whitespace();
    let relayers: u8 = parts.next().unwrap().parse().unwrap();
    let threshold: u32 = parts.next().unwrap().parse().unwrap();
    let list = parts.next().unwrap_or("-");
    let sigs = if list == "-" {
        std::vec::Vec::new()
    } else {
        list.split(',')
            .map(|item| {
                let (signer, kind) = item.split_once(':').unwrap_or_else(|| panic!("bad sig `{item}`"));
                let index: u8 = signer[1..].parse().unwrap();
                let signer = match &signer[..1] {
                    "r" => Signer::Relayer(index),
                    "x" => Signer::Outsider(index),
                    other => panic!("bad signer `{other}`"),
                };
                let kind = match kind {
                    "ok" => Kind::Valid,
                    "stale" => Kind::Stale,
                    "flip" => Kind::Flipped,
                    "swap" => Kind::Swapped,
                    other => panic!("bad kind `{other}`"),
                };
                (signer, kind)
            })
            .collect()
    };
    Case { relayers, threshold, sigs }
}

#[test]
fn seed_corpus_matches_the_model() {
    let corpus = include_str!("../test_fixtures/relayer_quorum_fuzz_corpus.txt");
    let cases: std::vec::Vec<Case> = corpus
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(parse)
        .collect();
    assert!(cases.len() >= 15, "seed corpus went missing");
    // Every outcome is represented.
    for outcome in [
        Ok(()),
        Err(BridgeError::NotRelayer),
        Err(BridgeError::DuplicateRelayerSignature),
        Err(BridgeError::MetaTxInvalidSignature),
        Err(BridgeError::BelowThreshold),
    ] {
        assert!(cases.iter().any(|c| expected(c) == outcome), "no seed for {outcome:?}");
    }
    for case in &cases {
        run(case);
    }
}

fn case_strategy() -> impl Strategy<Value = Case> {
    (1u8..=5).prop_flat_map(|relayers| {
        let signer = prop_oneof![
            8 => (0..relayers).prop_map(Signer::Relayer),
            1 => (0u8..2).prop_map(Signer::Outsider),
        ];
        let kind = prop_oneof![
            12 => Just(Kind::Valid),
            1 => Just(Kind::Stale),
            1 => Just(Kind::Flipped),
            1 => Just(Kind::Swapped),
        ];
        (Just(relayers), 1u32..=relayers as u32, prop::collection::vec((signer, kind), 0..8))
            .prop_map(|(relayers, threshold, sigs)| Case { relayers, threshold, sigs })
    })
}

fn cases() -> u32 {
    std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(64)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), .. ProptestConfig::default() })]

    #[test]
    fn random_signature_sets_match_the_model(case in case_strategy()) {
        run(&case);
    }
}
