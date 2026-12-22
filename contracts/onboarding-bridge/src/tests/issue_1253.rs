use super::*;

#[test]
fn delay_defaults_bounds_and_admin_authority() {
    let env = Env::default();
    let (bridge, _, _, _) = setup_bridge(&env);
    assert_eq!(bridge.query_commit_reveal_delay(), 5);
    for invalid in [0, 17_281, u32::MAX] {
        assert_eq!(bridge.try_set_commit_reveal_delay(&invalid), Err(Ok(BridgeError::InvalidAmount)));
    }
    for boundary in [1, 17_280] {
        bridge.set_commit_reveal_delay(&boundary);
        assert_eq!(bridge.query_commit_reveal_delay(), boundary);
    }
    env.mock_auths(&[]);
    assert!(bridge.try_set_commit_reveal_delay(&5).is_err());
}

#[test]
fn delay_is_snapshotted_and_reveal_works_at_exact_ledger() {
    let env = Env::default();
    env.ledger().set_sequence_number(100);
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let hash = commit_reveal_amount_hash(&env, &bridge.address, &source, &target, &asset, 10, 7);
    bridge.set_commit_reveal_delay(&8);
    let id = bridge.commit_fund(&source, &target, &asset, &hash, &1_000);
    bridge.set_commit_reveal_delay(&1);
    env.ledger().set_sequence_number(107);
    assert_eq!(bridge.try_reveal_fund(&id, &source, &target, &asset, &10, &7),
        Err(Ok(BridgeError::CommitmentNotMatured)));
    env.ledger().set_sequence_number(108);
    bridge.reveal_fund(&id, &source, &target, &asset, &10, &7);
    assert_eq!(check_balance(&env, &asset, &target), 10);
}

#[test]
fn pre_upgrade_commitment_keeps_five_ledger_delay() {
    let env = Env::default();
    env.ledger().set_sequence_number(100);
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let hash = commit_reveal_amount_hash(&env, &bridge.address, &source, &target, &asset, 10, 7);
    let id = bridge.commit_fund(&source, &target, &asset, &hash, &1_000);
    env.as_contract(&bridge.address, || env.storage().persistent().remove(&DataKey::CommitmentDelay(id)));
    bridge.set_commit_reveal_delay(&17_280);
    env.ledger().set_sequence_number(104);
    assert_eq!(bridge.try_reveal_fund(&id, &source, &target, &asset, &10, &7),
        Err(Ok(BridgeError::CommitmentNotMatured)));
    env.ledger().set_sequence_number(105);
    bridge.reveal_fund(&id, &source, &target, &asset, &10, &7);
}
