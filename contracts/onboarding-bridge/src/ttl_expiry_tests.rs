//! TTL-expiry behaviour, one test per storage type (#1278).
//!
//! Each test reads an entry's real TTL, moves the ledger sequence past it and
//! checks the documented outcome. Which entries live where, and which can be
//! restored, is documented in `docs/implementation-notes/storage-ttl-expiry.md`:
//!
//! * **Instance** (config, counters, admin): every state-changing call bumps
//!   it. Past its TTL the whole contract is archived and every call fails
//!   until the instance is restored (`RestoreFootprintOp` /
//!   `stellar contract restore`); nothing is lost.
//! * **Persistent** (commitments, timelocks, relayers, per-source data): not
//!   bumped on write, so each entry lives for the network minimum unless
//!   someone calls the matching `extend_*_ttl`. Past its TTL the entry is
//!   archived: calls that need it fail until it is restored; nothing is lost.
//! * **Temporary** (daily-limit and withdraw-window counters): bumped to the
//!   length of their window on write. Past their TTL they are deleted for
//!   good and cannot be restored, which is the intended reset.
//!
//! The soroban test host reports access to an archived entry as a host error
//! (it may also panic), so "fails" below means "does not return `Ok`".

extern crate std;

use crate::{BridgeError, DataKey, OnboardingBridge, OnboardingBridgeClient};
use soroban_sdk::{
    testutils::{
        storage::{Instance as _, Persistent as _, Temporary as _},
        Address as _, Ledger as _,
    },
    token, Address, BytesN, Env,
};

struct Setup<'a> {
    env: &'a Env,
    bridge: OnboardingBridgeClient<'a>,
    asset: Address,
    source: Address,
}

fn setup(env: &Env) -> Setup<'_> {
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.sequence_number = 1_000;
        li.timestamp = 1_700_000_000;
        // New persistent entries (the bridge's and the token's) get this TTL.
        // It is longer than the temporary-counter window, so the token stays
        // live while that test jumps past the window, and shorter than the
        // instance TTL, so the persistent test can expire one commitment alone.
        li.min_persistent_entry_ttl = 500_000;
        li.max_entry_ttl = 6_312_000;
    });
    let bridge_id = env.register(OnboardingBridge, ());
    let bridge = OnboardingBridgeClient::new(env, &bridge_id);
    let admin = Address::generate(env);
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    bridge.initialize(&admin, &Address::generate(env), &100u32, &None);
    bridge.add_asset(&asset, &None);
    let source = Address::generate(env);
    token::StellarAssetClient::new(env, &asset).mint(&source, &1_000_000_000);
    Setup { env, bridge, asset, source }
}

impl Setup<'_> {
    fn seq(&self) -> u32 {
        self.env.ledger().sequence()
    }
    fn jump_to(&self, sequence: u32) {
        self.env.ledger().set_sequence_number(sequence);
    }
    /// Last ledger on which the instance is still live.
    fn instance_live_until(&self) -> u32 {
        self.seq() + self.env.as_contract(&self.bridge.address, || self.env.storage().instance().get_ttl())
    }
    fn persistent_live_until(&self, key: &DataKey) -> u32 {
        self.seq() + self.env.as_contract(&self.bridge.address, || self.env.storage().persistent().get_ttl(key))
    }
    fn temporary_live_until(&self, key: &DataKey) -> u32 {
        self.seq() + self.env.as_contract(&self.bridge.address, || self.env.storage().temporary().get_ttl(key))
    }
    fn temporary_has(&self, key: &DataKey) -> bool {
        self.env.as_contract(&self.bridge.address, || self.env.storage().temporary().has(key))
    }
}

/// `true` when `call` returned `Ok(Ok(_))`; `false` for a contract error, a
/// host error or a panic (how the test host reports archived entries).
fn succeeds<T, E, I>(call: impl FnOnce() -> Result<Result<T, E>, Result<I, soroban_sdk::InvokeError>>) -> bool {
    matches!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(call)),
        Ok(Ok(Ok(_)))
    )
}

#[test]
fn instance_storage_expires_with_the_contract_unless_a_call_bumps_it() {
    let env = Env::default();
    let s = setup(&env);
    let live_until = s.instance_live_until();
    assert!(live_until > s.seq(), "initialize leaves the instance live");

    // The last live ledger still works.
    s.jump_to(live_until);
    assert_eq!(s.bridge.query_fee_bps(), 100);

    // One ledger later the instance (and with it the contract) is archived.
    s.jump_to(live_until + 1);
    assert!(
        !succeeds(|| s.bridge.try_query_fee_bps()),
        "a call past the instance TTL must fail until the instance is restored"
    );
}

#[test]
fn instance_storage_is_kept_alive_by_state_changing_calls() {
    let env = Env::default();
    let s = setup(&env);
    let first_live_until = s.instance_live_until();

    // Close to expiry (below the bump threshold of max/4), any state-changing
    // call extends the instance back to the maximum.
    s.jump_to(first_live_until - 10);
    s.bridge.add_asset(&s.env.register_stellar_asset_contract_v2(Address::generate(s.env)).address(), &None);
    let bumped_live_until = s.instance_live_until();
    assert!(bumped_live_until > first_live_until, "add_asset bumps the instance TTL");

    s.jump_to(first_live_until + 1);
    assert_eq!(s.bridge.query_fee_bps(), 100, "still live past the original TTL");
}

#[test]
fn persistent_entries_are_archived_past_their_ttl_unless_extended() {
    let env = Env::default();
    let s = setup(&env);
    let target = Address::generate(&env);
    let hash = BytesN::from_array(&env, &[7u8; 32]);
    let deadline = env.ledger().timestamp() + 30 * 86_400;
    let kept = s.bridge.commit_fund(&s.source, &target, &s.asset, &hash, &deadline);
    let lapsed = s.bridge.commit_fund(&s.source, &target, &s.asset, &hash, &deadline);

    let lapsed_live_until = s.persistent_live_until(&DataKey::Commitment(lapsed));
    assert!(
        s.instance_live_until() > lapsed_live_until + 1,
        "precondition: the instance outlives the commitment, so only the persistent entry expires"
    );

    // Extending one commitment before expiry keeps it; the other is left to lapse.
    s.bridge.extend_commitment_ttl(&kept, &1_000_000u32);
    assert!(s.persistent_live_until(&DataKey::Commitment(kept)) > lapsed_live_until + 1);

    s.jump_to(lapsed_live_until);
    assert_eq!(s.bridge.query_commitment(&lapsed).source, s.source, "live on its last ledger");

    s.jump_to(lapsed_live_until + 1);
    assert_eq!(s.bridge.query_commitment(&kept).source, s.source, "the extended entry survives");
    // No deposit is taken at commit time, so an archived commitment strands
    // no funds; it only has to be restored (or recommitted) to be revealed.
    assert!(
        !succeeds(|| s.bridge.try_query_commitment(&lapsed)),
        "the lapsed commitment is archived: unusable until restored"
    );
}

#[test]
fn temporary_entries_are_deleted_past_their_ttl_and_the_limit_window_resets() {
    let env = Env::default();
    let s = setup(&env);
    let limit = 10_000i128;
    s.bridge.set_source_daily_limit(&s.source, &s.asset, &limit, &None);

    let target = Address::generate(&env);
    s.bridge.fund_c_address(&s.source, &target, &s.asset, &limit, &None, &None);
    assert_eq!(
        s.bridge.try_fund_c_address(&s.source, &target, &s.asset, &1, &None, &None),
        Err(Ok(BridgeError::DailyLimitExceeded))
    );

    // The hourly usage counter for this (source, asset) pair lives in temporary storage.
    let bucket = env.ledger().timestamp() / 3_600;
    let key = DataKey::DailyUsage(s.source.clone(), s.asset.clone(), bucket);
    assert!(s.temporary_has(&key), "fund_c_address recorded usage in temporary storage");
    let live_until = s.temporary_live_until(&key);
    assert_eq!(live_until - s.seq(), crate::DAILY_USAGE_TTL_LEDGERS, "counters live for one window");

    // Move ledger and clock together (5 s per ledger) past the counter's TTL.
    let ledgers = live_until + 1 - s.seq();
    env.ledger().set_timestamp(env.ledger().timestamp() + ledgers as u64 * 5);
    s.jump_to(live_until + 1);

    assert!(!s.temporary_has(&key), "the expired counter is gone, not archived");
    // A fresh window: the full limit is available again.
    s.bridge.fund_c_address(&s.source, &target, &s.asset, &limit, &None, &None);
}
