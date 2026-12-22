use super::*;

fn tiers(env: &Env) -> Vec<FeeTier> {
    Vec::from_array(env, [
        FeeTier { min_volume: 0, max_volume: 99, fee_bps: 0 },
        FeeTier { min_volume: 100, max_volume: i128::MAX, fee_bps: 0 },
    ])
}

#[test]
fn rewards_follow_each_tier_and_legacy_setter_restores_one_x() {
    let env = Env::default();
    let (bridge, source, asset, admin) = setup_bridge(&env);
    let target = Address::generate(&env);
    let reward = env.register(TestToken, ());
    init_token(&env, &reward, &admin);
    mint_tokens(&env, &reward, &bridge.address, 1_000);
    bridge.set_loyalty_token(&reward, &1_000, &0, &None);
    assert_eq!(bridge.query_loyalty_multiplier(&source, &asset), 10_000);
    bridge.set_fee_tiers_with_rewards(&tiers(&env), &Vec::from_array(&env, [10_000, 20_000]), &None);
    bridge.fund_c_address(&source, &target, &asset, &100, &None, &None);
    assert_eq!(check_balance(&env, &reward, &source), 10);
    bridge.fund_c_address(&source, &target, &asset, &100, &None, &None);
    assert_eq!(check_balance(&env, &reward, &source), 30);
    bridge.set_fee_tiers(&tiers(&env), &None);
    bridge.fund_c_address(&source, &target, &asset, &100, &None, &None);
    assert_eq!(check_balance(&env, &reward, &source), 40);
}

#[test]
fn reward_cannot_spend_crosschain_reserve_even_when_same_token() {
    let env = Env::default();
    let (bridge, source, asset, admin) = setup_bridge(&env);
    let target = Address::generate(&env);
    mint_tokens(&env, &asset, &admin, 1_000);
    bridge.fund_crosschain_reserve(&asset, &1_000, &None);
    bridge.set_loyalty_token(&asset, &1_000, &0, &None);
    bridge.set_fee_tiers_with_rewards(&tiers(&env), &Vec::from_array(&env, [20_000, 30_000]), &None);
    bridge.fund_c_address(&source, &target, &asset, &100, &None, &None);
    assert_eq!(check_balance(&env, &asset, &source), 900);
    assert_eq!(check_balance(&env, &asset, &bridge.address), 1_000);
    assert_eq!(bridge.query_crosschain_reserve(&asset), 1_000);
}

#[test]
fn malformed_reward_configuration_is_atomic() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    assert_eq!(bridge.try_set_fee_tiers_with_rewards(&tiers(&env), &Vec::new(&env), &None),
        Err(Ok(BridgeError::MismatchedArrays)));
    assert_eq!(bridge.try_set_fee_tiers_with_rewards(&tiers(&env), &Vec::from_array(&env, [10_000, 100_001]), &None),
        Err(Ok(BridgeError::InvalidFeeBps)));
    assert_eq!(bridge.query_loyalty_multiplier(&source, &asset), 10_000);
}
