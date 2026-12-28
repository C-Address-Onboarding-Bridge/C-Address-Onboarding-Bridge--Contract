//! Boundary tests for every time-based rule (#1275).
//!
//! Off-by-one bugs at a deadline (#1109, #1180) are caught by checking each
//! rule at exactly `t - 1`, `t` and `t + 1`, where `t` is the instant the rule
//! changes its answer. All rules go through one helper, [`assert_boundary`],
//! which:
//!
//! * builds a **fresh** environment for each of the three instants, so a
//!   success at `t` can't consume state the `t + 1` check needs;
//! * moves only the ledger clock (`timestamp` or `sequence`) the rule reads,
//!   never wall-clock time, so the tests can't flake.
//!
//! Rules covered: timelock claim and reclaim (and cancel, which closes at
//! release), commit-reveal maturity, commitment expiry (at reveal and at
//! commit), and the start and end of the `execute_upgrade` window.

extern crate std;

use crate::{
    append_address_to_bytes, BridgeError, OnboardingBridge, OnboardingBridgeClient,
    COMMIT_REVEAL_MIN_DELAY_LEDGERS, RECLAIM_GRACE_SECONDS,
};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token, Address, Bytes, BytesN, Env, InvokeError,
};

const START_TIME: u64 = 1_700_000_000;
const START_SEQUENCE: u32 = 1_000;
const AMOUNT: i128 = 10_000;

/// Which ledger clock a rule reads.
#[derive(Clone, Copy, Debug)]
enum Clock {
    Timestamp,
    Sequence,
}

/// What a call should do at one instant.
#[derive(Clone, Copy, Debug)]
enum Expect {
    Ok,
    Err(BridgeError),
    /// The timing check passes: the call may still fail later for a reason
    /// that isn't timing (e.g. `execute_upgrade` on a hash with no WASM), but
    /// never with one of the rule's timing errors.
    PastTiming,
}

/// Normalized result of a client `try_` call: `None` is a host error.
type Outcome = Result<(), Option<BridgeError>>;

fn outcome<T, C>(result: Result<Result<T, C>, Result<BridgeError, InvokeError>>) -> Outcome {
    match result {
        Ok(_) => Ok(()),
        Err(Ok(error)) => Err(Some(error)),
        Err(Err(_)) => Err(None),
    }
}

/// Everything a rule's setup creates, for its call to use.
struct Fixture {
    bridge: Address,
    source: Address,
    target: Address,
    asset: Address,
    id: u64,
    nonce: u64,
    hash: BytesN<32>,
}

impl Fixture {
    fn client<'a>(&self, env: &'a Env) -> OnboardingBridgeClient<'a> {
        OnboardingBridgeClient::new(env, &self.bridge)
    }
}

fn base(env: &Env) -> Fixture {
    env.mock_all_auths();
    env.ledger().set_timestamp(START_TIME);
    env.ledger().set_sequence_number(START_SEQUENCE);
    let bridge = env.register(OnboardingBridge, ());
    let client = OnboardingBridgeClient::new(env, &bridge);
    let admin = Address::generate(env);
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    client.initialize(&admin, &Address::generate(env), &100u32, &None);
    client.add_asset(&asset, &None);
    let source = Address::generate(env);
    token::StellarAssetClient::new(env, &asset).mint(&source, &(AMOUNT * 10));
    Fixture {
        bridge,
        source,
        target: Address::generate(env),
        asset,
        id: 0,
        nonce: 42,
        hash: BytesN::from_array(env, &[0u8; 32]),
    }
}

/// The shared helper: runs `call` at `t - 1`, `t` and `t + 1` on `clock`,
/// each in a fresh environment prepared by `setup` (which returns `t`), and
/// checks the three outcomes. `timing_errors` are the errors this rule uses.
fn assert_boundary(
    rule: &str,
    clock: Clock,
    timing_errors: &[BridgeError],
    setup: impl Fn(&Env) -> (Fixture, u64),
    call: impl Fn(&Env, &Fixture) -> Outcome,
    expected: [Expect; 3],
) {
    for (offset, expect) in [-1i64, 0, 1].into_iter().zip(expected) {
        let env = Env::default();
        let (fixture, t) = setup(&env);
        let at = (t as i64 + offset) as u64;
        match clock {
            Clock::Timestamp => env.ledger().set_timestamp(at),
            Clock::Sequence => env.ledger().set_sequence_number(at as u32),
        }
        let got = call(&env, &fixture);
        let label = ["t-1", "t", "t+1"][(offset + 1) as usize];
        match expect {
            Expect::Ok => assert_eq!(got, Ok(()), "{rule} at {label} ({clock:?} {at})"),
            Expect::Err(error) => assert_eq!(got, Err(Some(error)), "{rule} at {label} ({clock:?} {at})"),
            Expect::PastTiming => assert!(
                !matches!(got, Err(Some(e)) if timing_errors.contains(&e)),
                "{rule} at {label} ({clock:?} {at}): timing check should pass, got {got:?}"
            ),
        }
    }
}

// --- timelocks ---------------------------------------------------------------

const RELEASE_DELAY: u64 = 1_000;

fn timelocked(env: &Env) -> Fixture {
    let mut f = base(env);
    f.id = f.client(env).fund_c_address_timelocked(
        &f.source,
        &f.target,
        &f.asset,
        &AMOUNT,
        &(START_TIME + RELEASE_DELAY),
        &0u64,
        &None,
        &None,
    );
    f
}

#[test]
fn claim_opens_exactly_at_release_time() {
    assert_boundary(
        "claim_timelocked",
        Clock::Timestamp,
        &[BridgeError::TimelockNotMatured],
        |env| (timelocked(env), START_TIME + RELEASE_DELAY),
        |env, f| outcome(f.client(env).try_claim_timelocked(&f.id)),
        [Expect::Err(BridgeError::TimelockNotMatured), Expect::Ok, Expect::Ok],
    );
}

#[test]
fn cancel_closes_exactly_at_release_time() {
    assert_boundary(
        "cancel_timelocked",
        Clock::Timestamp,
        &[BridgeError::TimelockNotMatured],
        |env| (timelocked(env), START_TIME + RELEASE_DELAY),
        |env, f| outcome(f.client(env).try_cancel_timelocked(&f.id)),
        [
            Expect::Ok,
            Expect::Err(BridgeError::TimelockNotMatured),
            Expect::Err(BridgeError::TimelockNotMatured),
        ],
    );
}

#[test]
fn reclaim_opens_exactly_after_the_grace_period() {
    assert_boundary(
        "reclaim_timelocked",
        Clock::Timestamp,
        &[BridgeError::TimelockNotMatured],
        |env| (timelocked(env), START_TIME + RELEASE_DELAY + RECLAIM_GRACE_SECONDS),
        |env, f| outcome(f.client(env).try_reclaim_timelocked(&f.id)),
        [Expect::Err(BridgeError::TimelockNotMatured), Expect::Ok, Expect::Ok],
    );
}

// --- commit-reveal -------------------------------------------------------------

const REVEAL_WINDOW: u64 = 600;

fn commitment_hash(env: &Env, f: &Fixture) -> BytesN<32> {
    let mut preimage = Bytes::new(env);
    preimage.extend_from_array(b"onboarding_bridge_commitment_v1");
    append_address_to_bytes(env, &mut preimage, &f.bridge);
    let network_id: Bytes = env.ledger().network_id().into();
    preimage.append(&network_id);
    append_address_to_bytes(env, &mut preimage, &f.source);
    append_address_to_bytes(env, &mut preimage, &f.target);
    append_address_to_bytes(env, &mut preimage, &f.asset);
    preimage.extend_from_array(&AMOUNT.to_be_bytes());
    preimage.extend_from_array(&f.nonce.to_be_bytes());
    env.crypto().sha256(&preimage).into()
}

fn committed(env: &Env) -> Fixture {
    let mut f = base(env);
    f.hash = commitment_hash(env, &f);
    f.id = f
        .client(env)
        .commit_fund(&f.source, &f.target, &f.asset, &f.hash, &(START_TIME + REVEAL_WINDOW));
    f
}

fn reveal(env: &Env, f: &Fixture) -> Outcome {
    outcome(f.client(env).try_reveal_fund(&f.id, &f.source, &f.target, &f.asset, &AMOUNT, &f.nonce))
}

#[test]
fn reveal_opens_exactly_after_the_minimum_delay() {
    assert_boundary(
        "reveal_fund maturity",
        Clock::Sequence,
        &[BridgeError::CommitmentNotMatured],
        |env| (committed(env), (START_SEQUENCE + COMMIT_REVEAL_MIN_DELAY_LEDGERS) as u64),
        reveal,
        [Expect::Err(BridgeError::CommitmentNotMatured), Expect::Ok, Expect::Ok],
    );
}

#[test]
fn reveal_closes_exactly_at_the_commitment_deadline() {
    assert_boundary(
        "reveal_fund expiry",
        Clock::Timestamp,
        &[BridgeError::CommitmentExpired],
        |env| {
            let f = committed(env);
            env.ledger().set_sequence_number(START_SEQUENCE + COMMIT_REVEAL_MIN_DELAY_LEDGERS);
            (f, START_TIME + REVEAL_WINDOW)
        },
        reveal,
        [
            Expect::Ok,
            Expect::Err(BridgeError::CommitmentExpired),
            Expect::Err(BridgeError::CommitmentExpired),
        ],
    );
}

#[test]
fn commit_is_refused_exactly_at_its_deadline() {
    let deadline = START_TIME + REVEAL_WINDOW;
    assert_boundary(
        "commit_fund deadline",
        Clock::Timestamp,
        &[BridgeError::TransactionExpired],
        |env| {
            let mut f = base(env);
            f.hash = commitment_hash(env, &f);
            (f, deadline)
        },
        |env, f| outcome(f.client(env).try_commit_fund(&f.source, &f.target, &f.asset, &f.hash, &deadline)),
        [
            Expect::Ok,
            Expect::Err(BridgeError::TransactionExpired),
            Expect::Err(BridgeError::TransactionExpired),
        ],
    );
}

// --- upgrades ----------------------------------------------------------------

fn scheduled_upgrade(env: &Env) -> (Fixture, u32) {
    let mut f = base(env);
    f.hash = BytesN::from_array(env, &[9u8; 32]);
    let executable_after = f.client(env).schedule_upgrade(&f.hash, &None);
    (f, executable_after)
}

fn execute(env: &Env, f: &Fixture) -> Outcome {
    outcome(f.client(env).try_execute_upgrade(&f.hash, &None))
}

const UPGRADE_TIMING: &[BridgeError] = &[BridgeError::UpgradeTimelockActive, BridgeError::UpgradeTimelockExpired];

#[test]
fn execute_upgrade_opens_exactly_when_the_timelock_ends() {
    assert_boundary(
        "execute_upgrade start",
        Clock::Sequence,
        UPGRADE_TIMING,
        |env| {
            let (f, executable_after) = scheduled_upgrade(env);
            (f, executable_after as u64)
        },
        execute,
        [Expect::Err(BridgeError::UpgradeTimelockActive), Expect::PastTiming, Expect::PastTiming],
    );
}

#[test]
fn execute_upgrade_closes_exactly_when_the_window_expires() {
    assert_boundary(
        "execute_upgrade end",
        Clock::Sequence,
        UPGRADE_TIMING,
        |env| {
            let (f, _) = scheduled_upgrade(env);
            let pending = f.client(env).query_pending_upgrade().expect("upgrade is scheduled");
            (f, pending.expires_after_ledger as u64)
        },
        execute,
        [
            Expect::PastTiming,
            Expect::Err(BridgeError::UpgradeTimelockExpired),
            Expect::Err(BridgeError::UpgradeTimelockExpired),
        ],
    );
}

#[test]
fn schedule_upgrade_reports_the_timelock_it_enforces() {
    let env = Env::default();
    let (_, executable_after) = scheduled_upgrade(&env);
    assert_eq!(executable_after, START_SEQUENCE + crate::UPGRADE_TIMELOCK_LEDGERS);
}
