//! Every admin function rejects callers other than the admin (#1274).
//!
//! `ADMIN_FUNCTIONS` is the table: one row per admin entry point, with valid
//! arguments. For each row the test invokes the function by name
//! (`try_invoke_contract`):
//!
//! 1. authorized only by a **non-admin** address: it must fail with an `Auth`
//!    error and change nothing;
//! 2. with the admin's authorization: it must *not* fail on auth. This
//!    control shows the arguments get past every check that runs before
//!    `admin.require_auth()`, so the failure in (1) really is the auth check.
//!
//! The list is not maintained by hand alone: `table_covers_every_admin_function`
//! scans `lib.rs` for public contract functions that load the stored admin
//! (`read_admin(&env)`) and call `admin.require_auth()`, and fails if one is
//! missing from the table, or if the table names a function that is no longer
//! admin-gated. Adding an admin function without a row fails CI.
//!
//! No contract code is changed by these tests.

extern crate std;

use crate::{FeeTier, OnboardingBridge, OnboardingBridgeClient};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    xdr::ScErrorType,
    Address, BytesN, Env, Error, IntoVal, Symbol, Val, Vec,
};

struct Ctx {
    env: Env,
    bridge: Address,
    asset: Address,
    other: Address,
}

const NONE: Option<u64> = None;

type Args = fn(&Ctx) -> Vec<Val>;

/// One row per admin function: name and a valid argument list.
const ADMIN_FUNCTIONS: &[(&str, Args)] = &[
    ("set_fee_bps", |c| (200u32, NONE).into_val(&c.env)),
    ("set_source_daily_limit", |c| (c.other.clone(), c.asset.clone(), 1_000i128, NONE).into_val(&c.env)),
    ("set_crosschain_max_per_event", |c| (c.asset.clone(), 1_000i128, NONE).into_val(&c.env)),
    ("set_crosschain_daily_limit", |c| (c.asset.clone(), 1_000i128, NONE).into_val(&c.env)),
    ("set_asset_daily_limit", |c| (c.asset.clone(), 1_000i128, NONE).into_val(&c.env)),
    ("set_asset_fee_cap", |c| (c.asset.clone(), 50u32, NONE).into_val(&c.env)),
    ("set_fee_collector", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("propose_new_fee_collector", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("set_admin", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("propose_new_admin", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("clear_pending_admin", |c| (NONE,).into_val(&c.env)),
    ("clear_pending_fee_collector", |c| (NONE,).into_val(&c.env)),
    ("set_minimum_amount", |c| (10i128, NONE).into_val(&c.env)),
    ("set_asset_minimum_amount", |c| (c.asset.clone(), Some(10i128), NONE).into_val(&c.env)),
    ("set_max_withdraw_per_tx", |c| (1_000i128, NONE).into_val(&c.env)),
    ("set_max_withdraw_per_window", |c| (1_000i128, NONE).into_val(&c.env)),
    ("set_referral_rate", |c| (50u32, NONE).into_val(&c.env)),
    ("pause", |c| (NONE,).into_val(&c.env)),
    ("unpause", |c| (NONE,).into_val(&c.env)),
    ("upgrade", |c| (BytesN::from_array(&c.env, &[1u8; 32]), NONE).into_val(&c.env)),
    ("schedule_upgrade", |c| (BytesN::from_array(&c.env, &[1u8; 32]), NONE).into_val(&c.env)),
    ("execute_upgrade", |c| (BytesN::from_array(&c.env, &[1u8; 32]), NONE).into_val(&c.env)),
    ("cancel_upgrade", |c| (NONE,).into_val(&c.env)),
    ("emergency_migrate", |c| (c.other.clone(), false, NONE).into_val(&c.env)),
    ("add_to_blocklist", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("remove_from_blocklist", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("add_to_allowlist", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("remove_from_allowlist", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("set_allowlist_mode", |c| (true, NONE).into_val(&c.env)),
    ("reclaim_tokens", |c| (c.asset.clone(), 1i128, c.other.clone(), NONE).into_val(&c.env)),
    ("add_asset", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("remove_asset", |c| (c.asset.clone(), NONE).into_val(&c.env)),
    ("add_swap_pool", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("remove_swap_pool", |c| (c.other.clone(), NONE).into_val(&c.env)),
    ("set_loyalty_token", |c| (c.asset.clone(), 100u32, 1i128, NONE).into_val(&c.env)),
    ("set_fee_tiers", |c| {
        let mut tiers = Vec::new(&c.env);
        tiers.push_back(FeeTier { min_volume: 0, max_volume: 1_000, fee_bps: 50 });
        (tiers, NONE).into_val(&c.env)
    }),
    ("fund_crosschain_reserve", |c| (c.asset.clone(), 1i128, NONE).into_val(&c.env)),
    ("withdraw_crosschain_reserve", |c| (c.asset.clone(), 1i128, NONE).into_val(&c.env)),
    ("add_relayer", |c| (BytesN::from_array(&c.env, &[2u8; 32]), NONE).into_val(&c.env)),
    ("remove_relayer", |c| (BytesN::from_array(&c.env, &[2u8; 32]), NONE).into_val(&c.env)),
    ("set_relayer_threshold", |c| (1u32, NONE).into_val(&c.env)),
    ("set_timelock_cancel_window", |c| (100u32, NONE).into_val(&c.env)),
    ("extend_instance_ttl", |c| (200_000u32, NONE).into_val(&c.env)),
    ("extend_persistent_ttl", |c| (c.asset.clone(), 200_000u32, NONE).into_val(&c.env)),
    ("extend_source_persistent_ttl", |c| (c.other.clone(), c.asset.clone(), 200_000u32, NONE).into_val(&c.env)),
    ("set_max_instance_ttl", |c| (200_000u32, NONE).into_val(&c.env)),
    ("set_max_persistent_ttl", |c| (200_000u32, NONE).into_val(&c.env)),
];

fn setup() -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    let bridge = env.register(OnboardingBridge, ());
    let client = OnboardingBridgeClient::new(&env, &bridge);
    let admin = Address::generate(&env);
    let asset = env.register_stellar_asset_contract_v2(admin.clone()).address();
    client.initialize(&admin, &Address::generate(&env), &100u32, &None);
    client.add_asset(&asset, &None);
    let other = Address::generate(&env);
    Ctx { env, bridge, asset, other }
}

fn invoke(c: &Ctx, name: &str, args: Vec<Val>) -> Result<(), Error> {
    match c.env.try_invoke_contract::<Val, Error>(&c.bridge, &Symbol::new(&c.env, name), args) {
        Ok(_) => Ok(()),
        Err(Ok(error)) => Err(error),
        Err(Err(invoke_error)) => panic!("{name}: could not decode the error: {invoke_error:?}"),
    }
}

#[test]
fn every_admin_function_rejects_a_non_admin_caller() {
    for (name, args) in ADMIN_FUNCTIONS {
        let c = setup();
        let caller = Address::generate(&c.env);
        let args = args(&c);
        let state_before = OnboardingBridgeClient::new(&c.env, &c.bridge).query_admin();
        c.env.mock_auths(&[MockAuth {
            address: &caller,
            invoke: &MockAuthInvoke {
                contract: &c.bridge,
                fn_name: name,
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        match invoke(&c, name, args) {
            Ok(()) => panic!("{name}: a non-admin call succeeded"),
            Err(error) => assert!(
                error.is_type(ScErrorType::Auth),
                "{name}: a non-admin call must fail on auth, got {error:?}"
            ),
        }
        c.env.mock_all_auths();
        assert_eq!(
            OnboardingBridgeClient::new(&c.env, &c.bridge).query_admin(),
            state_before,
            "{name}: the rejected call changed the admin"
        );
    }
}

#[test]
fn every_admin_function_gets_past_auth_for_the_admin() {
    for (name, args) in ADMIN_FUNCTIONS {
        let c = setup();
        let args = args(&c);
        // Every address authorizes, the admin included, and so do
        // sub-invocations such as token transfers, so only a function that
        // still fails on auth here has a broken row or is not admin-gated.
        c.env.mock_all_auths();
        if let Err(error) = invoke(&c, name, args) {
            assert!(
                !error.is_type(ScErrorType::Auth),
                "{name}: the admin's call failed on auth ({error:?}); the table's arguments are wrong \
                 or the function is not gated on the admin"
            );
        }
    }
}

/// Public contract functions in `lib.rs` that load the stored admin and
/// require its authorization.
fn admin_gated_functions_in_source() -> std::vec::Vec<std::string::String> {
    let source = include_str!("lib.rs");
    let mut found = std::vec::Vec::new();
    let mut in_impl = false;
    let mut current: Option<(std::string::String, bool, bool)> = None;
    let mut flush = |current: &mut Option<(std::string::String, bool, bool)>| {
        if let Some((name, reads_admin, requires_auth)) = current.take() {
            if reads_admin && requires_auth {
                found.push(name);
            }
        }
    };
    for line in source.lines() {
        if line.starts_with("#[contractimpl]") {
            in_impl = true;
            continue;
        }
        if !in_impl {
            continue;
        }
        if line == "}" {
            flush(&mut current);
            in_impl = false;
            continue;
        }
        if let Some(rest) = line.strip_prefix("    pub fn ") {
            flush(&mut current);
            let name: std::string::String = rest.chars().take_while(|ch| ch.is_alphanumeric() || *ch == '_').collect();
            current = Some((name, false, false));
            continue;
        }
        if let Some((_, reads_admin, requires_auth)) = current.as_mut() {
            *reads_admin |= line.contains("= read_admin(&env)");
            *requires_auth |= line.contains("admin.require_auth()");
        }
    }
    flush(&mut current);
    found
}

#[test]
fn table_covers_every_admin_function() {
    let in_source = admin_gated_functions_in_source();
    assert!(in_source.len() >= 40, "source scan found only {} admin functions", in_source.len());
    let in_table: std::vec::Vec<&str> = ADMIN_FUNCTIONS.iter().map(|(name, _)| *name).collect();

    let missing: std::vec::Vec<&std::string::String> =
        in_source.iter().filter(|name| !in_table.contains(&name.as_str())).collect();
    assert!(
        missing.is_empty(),
        "admin functions without a row in ADMIN_FUNCTIONS (add one): {missing:?}"
    );
    let stale: std::vec::Vec<&&str> =
        in_table.iter().filter(|name| !in_source.iter().any(|s| s == **name)).collect();
    assert!(stale.is_empty(), "rows for functions that are not admin-gated any more: {stale:?}");

    let mut unique = in_table.clone();
    unique.sort_unstable();
    unique.dedup();
    assert_eq!(unique.len(), in_table.len(), "duplicate rows in ADMIN_FUNCTIONS");
}
