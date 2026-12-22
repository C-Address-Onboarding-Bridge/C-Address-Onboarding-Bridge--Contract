use super::*;

#[test]
fn purge_is_permissionless_only_strictly_after_deadline_and_matches_cancel_balances() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let hash = BytesN::from_array(&env, &[1; 32]);
    let id = bridge.commit_fund(&source, &target, &asset, &hash, &100);
    let cancelled = bridge.commit_fund(&source, &target, &asset, &hash, &100);
    bridge.cancel_commitment(&cancelled);
    assert_eq!(check_balance(&env, &asset, &source), 1_000);
    env.mock_auths(&[]);
    env.ledger().set_timestamp(99);
    assert_eq!(bridge.try_purge_expired_commitment(&id), Err(Ok(BridgeError::CommitmentNotMatured)));
    env.ledger().set_timestamp(100);
    assert_eq!(bridge.try_purge_expired_commitment(&id), Err(Ok(BridgeError::CommitmentNotMatured)));
    env.ledger().set_timestamp(101);
    bridge.purge_expired_commitment(&id);
    assert_eq!(bridge.try_query_commitment(&id), Err(Ok(BridgeError::CommitmentNotFound)));
    assert_eq!(bridge.try_purge_expired_commitment(&id), Err(Ok(BridgeError::CommitmentNotFound)));
    assert_eq!(check_balance(&env, &asset, &source), 1_000);
    assert_eq!(check_balance(&env, &asset, &bridge.address), 0);
    assert_eq!(env.events().all().last().unwrap(), (bridge.address.clone(),
        ("CommitmentPurged",).into_val(&env), (id, source).into_val(&env)));
}

#[test]
fn revealed_commitment_cannot_be_purged() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let hash = commit_reveal_amount_hash(&env, &bridge.address, &source, &target, &asset, 10, 7);
    let id = bridge.commit_fund(&source, &target, &asset, &hash, &100);
    env.ledger().set_sequence_number(env.ledger().sequence() + 5);
    bridge.reveal_fund(&id, &source, &target, &asset, &10, &7);
    env.ledger().set_timestamp(101);
    assert_eq!(bridge.try_purge_expired_commitment(&id), Err(Ok(BridgeError::CommitmentAlreadyRevealed)));
}
