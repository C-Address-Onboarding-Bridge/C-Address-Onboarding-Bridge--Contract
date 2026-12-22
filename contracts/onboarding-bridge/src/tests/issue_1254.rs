use super::*;

#[test]
fn beneficiary_index_tracks_transfer_claim_cancel_and_reclaim() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let replacement = Address::generate(&env);
    let first = bridge.fund_c_address_timelocked(&source, &target, &asset, &10, &100, &0, &None, &None);
    let second = bridge.fund_c_address_timelocked(&source, &target, &asset, &10, &100, &0, &None, &None);
    let third = bridge.fund_c_address_timelocked(&source, &target, &asset, &10, &100, &0, &None, &None);
    assert_eq!(bridge.query_timelocked_by_beneficiary(&target, &0, &10).len(), 3);
    bridge.transfer_timelocked(&first, &replacement);
    assert_eq!(bridge.query_timelocked_by_beneficiary(&replacement, &0, &10).get(0).unwrap().0, first);
    assert_eq!(bridge.query_timelocked_by_beneficiary(&target, &0, &10).len(), 2);
    bridge.cancel_timelocked(&second);
    env.ledger().set_timestamp(100);
    bridge.claim_timelocked(&first);
    assert_eq!(check_balance(&env, &asset, &replacement), 10);
    assert!(bridge.query_timelocked_by_beneficiary(&replacement, &0, &10).is_empty());
    env.ledger().set_timestamp(100 + crate::RECLAIM_GRACE_SECONDS);
    bridge.reclaim_timelocked(&third);
    assert!(bridge.query_timelocked_by_beneficiary(&target, &0, &10).is_empty());
}

#[test]
fn stable_slot_pagination_is_bounded_and_index_ttl_is_maintained() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let mut ids = Vec::new(&env);
    for _ in 0..12 {
        ids.push_back(bridge.fund_c_address_timelocked(&source, &target, &asset, &10, &100, &0, &None, &None));
    }
    assert_eq!(bridge.query_timelocked_by_beneficiary(&target, &0, &u32::MAX).len(), 10);
    assert_eq!(bridge.query_timelocked_by_beneficiary(&target, &10, &10).len(), 2);
    assert!(bridge.query_timelocked_by_beneficiary(&target, &0, &0).is_empty());
    assert!(bridge.query_timelocked_by_beneficiary(&target, &u32::MAX, &10).is_empty());
    bridge.cancel_timelocked(&ids.get(0).unwrap());
    assert_eq!(bridge.query_timelocked_by_beneficiary(&target, &0, &10).len(), 9);
    assert_eq!(bridge.query_owner_index_slots(&true, &target), 12);
    let id = ids.get(1).unwrap();
    bridge.extend_timelock_ttl(&id, &100_000);
    env.as_contract(&bridge.address, || {
        for key in [DataKey::OwnerIndexCount(true, target.clone()),
            DataKey::OwnerIndexSlot(true, target.clone(), 1), DataKey::OwnerIndexPosition(true, id)] {
            assert!(env.storage().persistent().get_ttl(&key) >= 100_000);
        }
    });
}

#[test]
fn transfer_requires_beneficiary_and_rejects_blocked_target() {
    let env = Env::default();
    let (bridge, source, asset, _) = setup_bridge(&env);
    let target = Address::generate(&env);
    let replacement = Address::generate(&env);
    let id = bridge.fund_c_address_timelocked(&source, &target, &asset, &10, &100, &0, &None, &None);
    bridge.add_to_blocklist(&replacement, &None);
    assert_eq!(bridge.try_transfer_timelocked(&id, &replacement), Err(Ok(BridgeError::AddressBlocked)));
    env.mock_auths(&[]);
    assert!(bridge.try_transfer_timelocked(&id, &source).is_err());
    assert_eq!(bridge.query_timelocked_by_beneficiary(&target, &0, &10).len(), 1);
}
