#![cfg(feature = "testutils")]

use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger as _},
    Address, BytesN, Env, IntoVal, Vec,
};

use onboarding_bridge::OnboardingBridge;

#[contracttype]
pub enum TDataKey {
    Admin,
    Decimal,
    Name,
    Symbol,
    Initialized,
    Balance,
}

#[contract]
pub struct BenchToken;

#[contractimpl]
impl BenchToken {
    pub fn initialize(
        e: Env,
        admin: Address,
        decimal: u32,
        name: soroban_sdk::String,
        symbol: soroban_sdk::String,
    ) {
        e.storage().instance().set(&TDataKey::Admin, &admin);
        e.storage().instance().set(&TDataKey::Decimal, &decimal);
        e.storage().instance().set(&TDataKey::Name, &name);
        e.storage().instance().set(&TDataKey::Symbol, &symbol);
        e.storage().instance().set(&TDataKey::Initialized, &true);
    }

    pub fn mint(e: Env, to: Address, amount: i128) {
        let admin: Address = e.storage().instance().get(&TDataKey::Admin).unwrap();
        admin.require_auth();
        let bal = Self::balance(e.clone(), to.clone());
        e.storage()
            .persistent()
            .set(&(TDataKey::Balance, to), &(bal + amount));
    }

    pub fn balance(e: Env, id: Address) -> i128 {
        e.storage()
            .persistent()
            .get(&(TDataKey::Balance, id))
            .unwrap_or(0)
    }

    pub fn transfer(e: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let from_bal = Self::balance(e.clone(), from.clone());
        if from_bal < amount {
            panic!("insufficient balance");
        }
        let to_bal = Self::balance(e.clone(), to.clone());
        e.storage()
            .persistent()
            .set(&(TDataKey::Balance, from), &(from_bal - amount));
        e.storage()
            .persistent()
            .set(&(TDataKey::Balance, to), &(to_bal + amount));
    }
}

struct BenchResult {
    function_name: &'static str,
    variant: &'static str,
    cpu_insns: u64,
    mem_bytes: u64,
}

fn setup_env() -> (Env, Address, Address, Address, Address) {
    let env = Env::default();
    env.mock_all_auths();

    let bridge_id = env.register(OnboardingBridge, ());
    let token_id = env.register(BenchToken, ());

    let admin = Address::generate(&env);
    let fee_collector = Address::generate(&env);

    let token = BenchTokenClient::new(&env, &token_id);
    token.initialize(
        &admin,
        &7u32,
        &"Bench".into_val(&env),
        &"BCH".into_val(&env),
    );

    (env, bridge_id, token_id, admin, fee_collector)
}

fn bench_initialize() -> BenchResult {
    let (env, bridge_id, _token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.initialize(&admin, &fee_collector, &100u32, &None);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "initialize",
        variant: "first_time",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_fund_c_address(amount: i128, variant: &'static str) -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &(amount * 2));
    let target = Address::generate(&env);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.fund_c_address(&user, &target, &token_id, &amount, &None, &None);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "fund_c_address",
        variant,
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_batch_fund(batch_size: u32) -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &(1000i128 * batch_size as i128 * 2));

    let mut targets = Vec::new(&env);
    let mut amounts = Vec::new(&env);
    for _ in 0..batch_size {
        targets.push_back(Address::generate(&env));
        amounts.push_back(1000i128);
    }

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.batch_fund_c_address(&user, &targets, &amounts, &token_id, &None, &None);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    let variant_str = match batch_size {
        1 => "batch_1",
        5 => "batch_5",
        10 => "batch_10",
        50 => "batch_50",
        _ => "batch_other",
    };

    BenchResult {
        function_name: "batch_fund_c_address",
        variant: variant_str,
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_set_fee_bps() -> BenchResult {
    let (env, bridge_id, _token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.set_fee_bps(&200u32, &None);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "set_fee_bps",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_withdraw_fees() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &10_000i128);
    let target = Address::generate(&env);
    bridge.fund_c_address(&user, &target, &token_id, &5000i128, &None, &None);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.withdraw_fees(&token_id, &50i128, &None);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "withdraw_fees",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_query_fee_bps() -> BenchResult {
    let (env, bridge_id, _token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.query_fee_bps();

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "query_fee_bps",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_query_balance() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);

    let user = Address::generate(&env);
    token.mint(&user, &1000i128);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.query_balance(&user, &token_id);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "query_balance",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_query_total_bridged() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.query_total_bridged(&token_id);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "query_total_bridged",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

// ── Second-sprint feature benchmarks ──────────────────────────────────────────

fn bench_fund_c_address_timelocked() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &20_000i128);
    let target = Address::generate(&env);
    let release_time = env.ledger().timestamp() + 365 * 86_400u64;

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.fund_c_address_timelocked(
        &user,
        &target,
        &token_id,
        &10_000i128,
        &release_time,
        &0u64,
        &None,
        &None,
    );

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "fund_c_address_timelocked",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_claim_timelocked() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &20_000i128);
    let target = Address::generate(&env);
    let release_time = env.ledger().timestamp() + 86_400u64;
    let id = bridge.fund_c_address_timelocked(
        &user,
        &target,
        &token_id,
        &10_000i128,
        &release_time,
        &0u64,
        &None,
        &None,
    );
    env.ledger().set_timestamp(release_time + 1);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.claim_timelocked(&id);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "claim_timelocked",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_batch_claim_timelocked(batch_size: u32) -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &(10_000i128 * batch_size as i128));
    let release_time = env.ledger().timestamp() + 86_400u64;
    let mut ids = Vec::new(&env);
    for _ in 0..batch_size {
        let target = Address::generate(&env);
        let id = bridge.fund_c_address_timelocked(
            &user,
            &target,
            &token_id,
            &10_000i128,
            &release_time,
            &0u64,
            &None,
            &None,
        );
        ids.push_back(id);
    }
    env.ledger().set_timestamp(release_time + 1);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.batch_claim_timelocked(&ids);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "batch_claim_timelocked",
        variant: match batch_size {
            1 => "1",
            10 => "10",
            25 => "25",
            _ => "custom",
        },
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_commit_fund() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    let target = Address::generate(&env);
    let mut preimage = soroban_sdk::Bytes::new(&env);
    preimage.extend_from_array(b"onboarding_bridge_commitment_v1");
    let mut address_buffer = [0u8; 64];
    let bridge_string = bridge_id.to_string();
    let bridge_length = bridge_string.len() as usize;
    bridge_string.copy_into_slice(&mut address_buffer[..bridge_length]);
    preimage.append(&soroban_sdk::Bytes::from_slice(
        &env,
        &address_buffer[..bridge_length],
    ));
    preimage.append(&env.ledger().network_id().into());
    for address in [&user, &target, &token_id] {
        let address_string = address.to_string();
        let length = address_string.len() as usize;
        address_string.copy_into_slice(&mut address_buffer[..length]);
        preimage.append(&soroban_sdk::Bytes::from_slice(
            &env,
            &address_buffer[..length],
        ));
    }
    preimage.extend_from_array(&10_000i128.to_be_bytes());
    preimage.extend_from_array(&1u64.to_be_bytes());
    let amount_hash: BytesN<32> = env.crypto().sha256(&preimage).into();
    let deadline = env.ledger().timestamp() + 86_400;

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.commit_fund(&user, &target, &token_id, &amount_hash, &deadline);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "commit_fund",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_reveal_fund() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    let target = Address::generate(&env);
    let amount: i128 = 10_000;
    let nonce: u64 = 1;
    token.mint(&user, &(amount * 2));

    let mut preimage = soroban_sdk::Bytes::new(&env);
    preimage.extend_from_array(&amount.to_be_bytes());
    preimage.extend_from_array(&nonce.to_be_bytes());
    let amount_hash: BytesN<32> = env.crypto().sha256(&preimage).into();
    let deadline = env.ledger().timestamp() + 86_400;
    let id = bridge.commit_fund(&user, &target, &token_id, &amount_hash, &deadline);
    env.ledger()
        .set_sequence_number(env.ledger().sequence() + 6);

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.reveal_fund(&id, &user, &target, &token_id, &amount, &nonce);

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "reveal_fund",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn bench_tiered_fee_lookup() -> BenchResult {
    let (env, bridge_id, token_id, admin, fee_collector) = setup_env();
    let bridge = onboarding_bridge::OnboardingBridgeClient::new(&env, &bridge_id);
    let token = BenchTokenClient::new(&env, &token_id);

    bridge.initialize(&admin, &fee_collector, &100u32, &None);
    bridge.add_asset(&token_id, &None);

    let user = Address::generate(&env);
    token.mint(&user, &2_000_000i128);

    let tiers = Vec::from_array(
        &env,
        [
            onboarding_bridge::FeeTier {
                min_volume: 0,
                max_volume: 1_000i128,
                fee_bps: 10u32,
            },
            onboarding_bridge::FeeTier {
                min_volume: 1_001i128,
                max_volume: 10_000i128,
                fee_bps: 25u32,
            },
            onboarding_bridge::FeeTier {
                min_volume: 10_001i128,
                max_volume: 1_000_000i128,
                fee_bps: 50u32,
            },
        ],
    );
    bridge.set_fee_tiers(&tiers, &None);

    // Fund once to build volume so tiered lookup is exercised.
    bridge.fund_c_address(
        &user,
        &Address::generate(&env),
        &token_id,
        &10_000i128,
        &None,
        &None,
    );

    env.cost_estimate().budget().reset_default();
    env.cost_estimate().budget().reset_tracker();

    bridge.fund_c_address(
        &user,
        &Address::generate(&env),
        &token_id,
        &10_000i128,
        &None,
        &None,
    );

    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let mem = env.cost_estimate().budget().memory_bytes_cost();

    BenchResult {
        function_name: "fund_c_address/tiered_fee",
        variant: "default",
        cpu_insns: cpu,
        mem_bytes: mem,
    }
}

fn main() {
    let results = vec![
        bench_initialize(),
        bench_fund_c_address(100, "minimum"),
        bench_fund_c_address(5_000, "average"),
        bench_fund_c_address(1_000_000, "maximum"),
        bench_batch_fund(1),
        bench_batch_fund(5),
        bench_batch_fund(10),
        bench_batch_fund(50),
        bench_set_fee_bps(),
        bench_withdraw_fees(),
        bench_query_fee_bps(),
        bench_query_balance(),
        bench_query_total_bridged(),
        // Second-sprint features
        bench_fund_c_address_timelocked(),
        bench_claim_timelocked(),
        bench_batch_claim_timelocked(1),
        bench_batch_claim_timelocked(10),
        bench_batch_claim_timelocked(25),
        bench_commit_fund(),
        bench_reveal_fund(),
        bench_tiered_fee_lookup(),
    ];

    println!("===BENCHMARK_JSON_BEGIN===");
    println!("{{");
    println!("  \"benchmark_results\": [");
    for (i, r) in results.iter().enumerate() {
        let comma = if i < results.len() - 1 { "," } else { "" };
        println!(
            "    {{ \"function\": \"{}\", \"variant\": \"{}\", \"cpu_insns\": {}, \"mem_bytes\": {} }}{}",
            r.function_name, r.variant, r.cpu_insns, r.mem_bytes, comma
        );
    }
    println!("  ]");
    println!("}}");
    println!("===BENCHMARK_JSON_END===");
}

#[cfg(test)]
mod bench_tests {
    use super::*;

    #[test]
    #[ignore = "TODO(next-bounty): benchmarks call fund_c_address and friends, which are still todo!() stubs; un-ignore once they are implemented"]
    fn run_all_benchmarks() {
        let results = vec![
            bench_initialize(),
            bench_fund_c_address(100, "minimum"),
            bench_fund_c_address(5_000, "average"),
            bench_fund_c_address(1_000_000, "maximum"),
            bench_batch_fund(1),
            bench_batch_fund(5),
            bench_batch_fund(10),
            bench_batch_fund(50),
            bench_set_fee_bps(),
            bench_withdraw_fees(),
            bench_query_fee_bps(),
            bench_query_balance(),
            bench_query_total_bridged(),
            // Second-sprint features
            bench_fund_c_address_timelocked(),
            bench_claim_timelocked(),
            bench_batch_claim_timelocked(1),
            bench_batch_claim_timelocked(10),
            bench_batch_claim_timelocked(25),
            bench_commit_fund(),
            bench_reveal_fund(),
            bench_tiered_fee_lookup(),
        ];

        for r in &results {
            assert!(
                r.cpu_insns > 0,
                "{}/{} should use CPU",
                r.function_name,
                r.variant
            );
            assert!(
                r.mem_bytes > 0,
                "{}/{} should use memory",
                r.function_name,
                r.variant
            );
        }
    }
}
