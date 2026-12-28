use super::*;

#[test]
fn source_index_tracks_reveal_cancel_and_permissionless_purge() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let hash = commit_reveal_amount_hash(&env, &bridge.address, &source, &target, &asset, 10, 7);
    let reveal = bridge.commit_fund(&source, &target, &asset, &hash, &100);
    let cancel = bridge.commit_fund(&source, &target, &asset, &hash, &100);
    let purge = bridge.commit_fund(&source, &target, &asset, &hash, &100);
    assert_eq!(bridge.query_commitments_by_source(&source, &0, &10).len(), 3);
    bridge.cancel_commitment(&cancel);
    env.ledger().set_sequence_number(env.ledger().sequence() + 5);
    bridge.reveal_fund(&reveal, &source, &target, &asset, &10, &7);
    assert_eq!(bridge.query_commitments_by_source(&source, &0, &10).get(0).unwrap().0, purge);
    env.mock_auths(&[]);
    env.ledger().set_timestamp(100);
    assert_eq!(bridge.try_purge_expired_commitment(&purge), Err(Ok(BridgeError::CommitmentNotMatured)));
    env.ledger().set_timestamp(101);
    bridge.purge_expired_commitment(&purge);
    assert!(bridge.query_commitments_by_source(&source, &0, &10).is_empty());
}

#[test]
fn source_pages_are_bounded_isolated_and_backfill_is_idempotent() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let other = Address::generate(&env);
    let hash = BytesN::from_array(&env, &[1; 32]);
    let mut ids = Vec::new(&env);
    for _ in 0..12 { ids.push_back(bridge.commit_fund(&source, &other, &asset, &hash, &100)); }
    assert_eq!(bridge.query_commitments_by_source(&source, &0, &u32::MAX).len(), 10);
    assert_eq!(bridge.query_commitments_by_source(&source, &10, &10).len(), 2);
    assert!(bridge.query_commitments_by_source(&source, &0, &0).is_empty());
    assert!(bridge.query_commitments_by_source(&source, &u32::MAX, &10).is_empty());
    assert!(bridge.query_commitments_by_source(&other, &0, &10).is_empty());
    assert_eq!(bridge.try_index_existing_entries(&false, &ids), Err(Ok(BridgeError::InvalidAmount)));
    let first = ids.get(0).unwrap();
    env.as_contract(&bridge.address, || crate::remove_owner_index(&env, false, first));
    bridge.index_existing_entries(&false, &Vec::from_array(&env, [first]));
    bridge.index_existing_entries(&false, &Vec::from_array(&env, [first]));
    assert_eq!(bridge.query_owner_index_slots(&false, &source), 13);
    bridge.extend_commitment_ttl(&first, &100_000);
    env.as_contract(&bridge.address, || {
        assert!(env.storage().persistent().get_ttl(&DataKey::OwnerIndexPosition(false, first)) >= 100_000);
        assert!(env.storage().persistent().get_ttl(&DataKey::CommitmentDelay(first)) >= 100_000);
    });
}
