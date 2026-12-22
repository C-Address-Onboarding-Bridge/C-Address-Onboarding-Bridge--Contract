//! Fuzz tests for `commit_fund` / `reveal_fund` / `cancel_commitment` (#1277).
//!
//! Each case runs a random sequence of operations against a fresh contract and
//! a real Stellar Asset Contract token, alongside a small model of what the
//! contract should do. After every operation it checks:
//!
//! * **Conservation:** the token balances of the source, every target and the
//!   contract always add up to the amount minted. A successful reveal moves
//!   exactly the committed amount out of the source, split between the target
//!   (net) and the contract (fee). A failed call moves nothing.
//! * **At most one release per commitment:** a reveal succeeds only for a
//!   commitment that exists, was not revealed or cancelled, is matured, is
//!   before its deadline and has the right preimage, and then never again.
//! * **Error precedence:** failures return the error the model predicts, in
//!   the order `reveal_fund` checks them.
//!
//! Hashes, deadlines and reveal order are all fuzzed: reveals use the right or
//! a perturbed amount/nonce, deadlines range from already-passed to far
//! future, and reveals, cancels, purges and ledger advances interleave.
//!
//! **Purge path.** The contract has no purge entry point: an unrevealed
//! commitment disappears either through `cancel_commitment` or when its
//! persistent entry's TTL runs out and nobody restores it. The `purge`
//! operation removes the entry directly to model the second case (a deposit is
//! only taken at reveal time, so nothing may move once the entry is gone). The
//! real expiry is covered in `ttl_expiry_tests.rs`.
//!
//! **Seed corpus.** `test_fixtures/commit_reveal_fuzz_corpus.txt` holds
//! hand-written scenarios replayed on every run before the random cases. Add a
//! line there for each failure proptest finds (it prints the shrunk case).

extern crate std;

use crate::{append_address_to_bytes, BridgeError, DataKey, OnboardingBridge, OnboardingBridgeClient};
use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token, Address, Bytes, BytesN, Env,
};

const FEE_BPS: u32 = 100; // 1%
const MINTED: i128 = 1_000_000_000_000;
const MIN_DELAY_LEDGERS: u32 = 5; // COMMIT_REVEAL_MIN_DELAY_LEDGERS

#[derive(Clone, Debug)]
enum Op {
    Commit { amount: i128, nonce: u64, deadline_secs: u64 },
    Reveal { slot: usize, amount_delta: i128, nonce_delta: u64 },
    Cancel { slot: usize },
    Purge { slot: usize },
    Time(u64),
    Ledgers(u32),
}

#[derive(Clone, Debug, PartialEq)]
enum State {
    Pending,
    Revealed,
    Gone, // cancelled or purged: the entry no longer exists
}

struct Commitment {
    id: u64,
    target: Address,
    amount: i128,
    nonce: u64,
    deadline: u64,
    committed_at: u32,
    state: State,
}

struct Harness<'a> {
    env: &'a Env,
    bridge: OnboardingBridgeClient<'a>,
    token: token::Client<'a>,
    asset: Address,
    source: Address,
    commitments: std::vec::Vec<Commitment>,
}

impl<'a> Harness<'a> {
    fn new(env: &'a Env) -> Self {
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000_000);
        env.ledger().set_sequence_number(100);
        let bridge_id = env.register(OnboardingBridge, ());
        let bridge = OnboardingBridgeClient::new(env, &bridge_id);
        let admin = Address::generate(env);
        let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
        bridge.initialize(&admin, &Address::generate(env), &FEE_BPS, &None);
        bridge.add_asset(&asset, &None);
        let source = Address::generate(env);
        token::StellarAssetClient::new(env, &asset).mint(&source, &MINTED);
        Harness {
            env,
            bridge,
            token: token::Client::new(env, &asset),
            asset,
            source,
            commitments: std::vec::Vec::new(),
        }
    }

    fn hash(&self, target: &Address, amount: i128, nonce: u64) -> BytesN<32> {
        let env = self.env;
        let mut preimage = Bytes::new(env);
        preimage.extend_from_array(b"onboarding_bridge_commitment_v1");
        append_address_to_bytes(env, &mut preimage, &self.bridge.address);
        let network_id: Bytes = env.ledger().network_id().into();
        preimage.append(&network_id);
        append_address_to_bytes(env, &mut preimage, &self.source);
        append_address_to_bytes(env, &mut preimage, target);
        append_address_to_bytes(env, &mut preimage, &self.asset);
        preimage.extend_from_array(&amount.to_be_bytes());
        preimage.extend_from_array(&nonce.to_be_bytes());
        env.crypto().sha256(&preimage).into()
    }

    fn total(&self) -> i128 {
        let mut total = self.token.balance(&self.source) + self.token.balance(&self.bridge.address);
        for c in &self.commitments {
            total += self.token.balance(&c.target);
        }
        total
    }

    fn slot(&self, slot: usize) -> Option<usize> {
        (!self.commitments.is_empty()).then(|| slot % self.commitments.len())
    }

    fn apply(&mut self, op: &Op) {
        let env = self.env;
        let now = env.ledger().timestamp();
        match *op {
            Op::Time(secs) => env.ledger().set_timestamp(now + secs),
            Op::Ledgers(n) => env.ledger().set_sequence_number(env.ledger().sequence() + n),
            Op::Commit { amount, nonce, deadline_secs } => {
                let target = Address::generate(env);
                let deadline = now + deadline_secs;
                let hash = self.hash(&target, amount, nonce);
                let result = self
                    .bridge
                    .try_commit_fund(&self.source, &target, &self.asset, &hash, &deadline);
                if deadline_secs == 0 {
                    assert_eq!(result, Err(Ok(BridgeError::TransactionExpired)), "{op:?}");
                    return;
                }
                let id = result.expect("commit_fund").expect("commit_fund id");
                assert_eq!(id, self.commitments.len() as u64, "ids are sequential");
                self.commitments.push(Commitment {
                    id,
                    target,
                    amount,
                    nonce,
                    deadline,
                    committed_at: env.ledger().sequence(),
                    state: State::Pending,
                });
            }
            Op::Cancel { slot } => {
                let Some(i) = self.slot(slot) else { return };
                let result = self.bridge.try_cancel_commitment(&self.commitments[i].id);
                let c = &mut self.commitments[i];
                let expected = match c.state {
                    State::Gone => Err(BridgeError::CommitmentNotFound),
                    State::Revealed => Err(BridgeError::CommitmentAlreadyRevealed),
                    State::Pending => Ok(()),
                };
                match expected {
                    Ok(()) => {
                        assert_eq!(result, Ok(Ok(())), "{op:?}");
                        c.state = State::Gone;
                    }
                    Err(e) => assert_eq!(result, Err(Ok(e)), "{op:?}"),
                }
            }
            Op::Purge { slot } => {
                let Some(i) = self.slot(slot) else { return };
                let id = self.commitments[i].id;
                env.as_contract(&self.bridge.address, || {
                    env.storage().persistent().remove(&DataKey::Commitment(id));
                });
                self.commitments[i].state = State::Gone;
            }
            Op::Reveal { slot, amount_delta, nonce_delta } => {
                let Some(i) = self.slot(slot) else { return };
                let c = &self.commitments[i];
                let amount = c.amount.saturating_add(amount_delta);
                let nonce = c.nonce.wrapping_add(nonce_delta);
                let target = c.target.clone();
                let expected = if c.state == State::Gone {
                    Err(BridgeError::CommitmentNotFound)
                } else if c.state == State::Revealed {
                    Err(BridgeError::CommitmentAlreadyRevealed)
                } else if now >= c.deadline {
                    Err(BridgeError::CommitmentExpired)
                } else if env.ledger().sequence() < c.committed_at + MIN_DELAY_LEDGERS {
                    Err(BridgeError::CommitmentNotMatured)
                } else if amount != c.amount || nonce != c.nonce {
                    Err(BridgeError::CommitmentHashMismatch)
                } else if amount <= 0 {
                    Err(BridgeError::InvalidAmount)
                } else {
                    Ok(())
                };

                let source_before = self.token.balance(&self.source);
                let target_before = self.token.balance(&target);
                let contract_before = self.token.balance(&self.bridge.address);
                let result = self.bridge.try_reveal_fund(
                    &c.id, &self.source, &target, &self.asset, &amount, &nonce,
                );
                let source_delta = source_before - self.token.balance(&self.source);
                let target_delta = self.token.balance(&target) - target_before;
                let fee = self.token.balance(&self.bridge.address) - contract_before;
                match expected {
                    Ok(()) => {
                        assert_eq!(result, Ok(Ok(())), "{op:?}");
                        assert_eq!(source_delta, amount, "source pays exactly the committed amount");
                        assert!(fee >= 0 && target_delta >= 0, "fee {fee}, net {target_delta}");
                        assert_eq!(target_delta + fee, amount, "net + fee == amount");
                        assert!(fee <= amount * FEE_BPS as i128 / 10_000 + 1, "fee {fee} above 1%");
                        self.commitments[i].state = State::Revealed;
                    }
                    Err(e) => {
                        assert_eq!(result, Err(Ok(e)), "{op:?}");
                        assert_eq!((source_delta, target_delta, fee), (0, 0, 0), "a failed reveal moves nothing");
                    }
                }
            }
        }
        assert_eq!(self.total(), MINTED, "conservation after {op:?}");
    }
}

fn run(ops: &[Op]) {
    let env = Env::default();
    let mut h = Harness::new(&env);
    for op in ops {
        h.apply(op);
    }
    // Every revealed commitment released exactly its net amount to its own target.
    let released: i128 = h.commitments.iter().map(|c| h.token.balance(&c.target)).sum();
    let revealed_gross: i128 = h
        .commitments
        .iter()
        .filter(|c| c.state == State::Revealed)
        .map(|c| c.amount)
        .sum();
    assert_eq!(MINTED - h.token.balance(&h.source), revealed_gross);
    assert_eq!(released + h.token.balance(&h.bridge.address), revealed_gross);
}

fn parse_scenario(line: &str) -> std::vec::Vec<Op> {
    line.split(';')
        .map(|step| {
            let words: std::vec::Vec<&str> = step.split_whitespace().collect();
            let n = |i: usize| words[i].parse::<i128>().unwrap_or_else(|_| panic!("bad number in `{step}`"));
            match words[0] {
                "commit" => Op::Commit { amount: n(1), nonce: n(2) as u64, deadline_secs: n(3) as u64 },
                "reveal" => Op::Reveal { slot: n(1) as usize, amount_delta: n(2), nonce_delta: n(3) as u64 },
                "cancel" => Op::Cancel { slot: n(1) as usize },
                "purge" => Op::Purge { slot: n(1) as usize },
                "time" => Op::Time(n(1) as u64),
                "ledgers" => Op::Ledgers(n(1) as u32),
                other => panic!("unknown operation `{other}` in `{step}`"),
            }
        })
        .collect()
}

#[test]
fn seed_corpus_scenarios_hold_the_invariants() {
    let corpus = include_str!("../test_fixtures/commit_reveal_fuzz_corpus.txt");
    let scenarios: std::vec::Vec<&str> = corpus
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    assert!(scenarios.len() >= 15, "seed corpus went missing");
    for line in scenarios {
        run(&parse_scenario(line));
    }
}

#[test]
fn seed_corpus_covers_each_operation() {
    let corpus = include_str!("../test_fixtures/commit_reveal_fuzz_corpus.txt");
    for op in ["commit", "reveal", "cancel", "purge", "time", "ledgers"] {
        assert!(
            corpus.lines().any(|l| !l.starts_with('#') && l.split(';').any(|s| s.trim().starts_with(op))),
            "no seed scenario uses `{op}`"
        );
    }
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (prop_oneof![Just(0i128), Just(1i128), -10i128..0, 1i128..1_000_000_000], any::<u64>(),
              prop_oneof![Just(0u64), 1u64..120, 120u64..100_000])
            .prop_map(|(amount, nonce, deadline_secs)| Op::Commit { amount, nonce, deadline_secs }),
        4 => (0usize..8, prop_oneof![6 => Just(0i128), 1 => -3i128..4], prop_oneof![6 => Just(0u64), 1 => 1u64..3])
            .prop_map(|(slot, amount_delta, nonce_delta)| Op::Reveal { slot, amount_delta, nonce_delta }),
        1 => (0usize..8).prop_map(|slot| Op::Cancel { slot }),
        1 => (0usize..8).prop_map(|slot| Op::Purge { slot }),
        2 => prop_oneof![Just(1u64), 1u64..200, 200u64..10_000].prop_map(Op::Time),
        2 => (1u32..8).prop_map(Op::Ledgers),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 96, .. ProptestConfig::default() })]

    #[test]
    fn random_commit_reveal_sequences_conserve_funds(ops in prop::collection::vec(op_strategy(), 1..24)) {
        run(&ops);
    }
}
