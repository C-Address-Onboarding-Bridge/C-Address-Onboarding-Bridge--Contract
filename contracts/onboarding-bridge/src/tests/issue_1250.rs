use super::*;

fn key(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, SigningKey::from_bytes(&[seed; 32]).verifying_key().as_bytes())
}

#[test]
fn replacement_preserves_quorum_and_records_both_keys() {
    let env = Env::default();
    let (bridge, _, _, admin) = setup_bridge(&env);
    let old = key(&env, 1);
    let new = key(&env, 2);
    bridge.add_relayer(&old, &None);
    bridge.set_relayer_threshold(&1, &None);
    bridge.replace_relayer(&old, &new);
    assert!(!bridge.query_is_relayer(&old));
    assert!(bridge.query_is_relayer(&new));
    assert_eq!(bridge.query_relayer_threshold(), 1);
    assert_eq!(env.events().all().last().unwrap(), (
        bridge.address.clone(), ("RelayerReplaced",).into_val(&env),
        (admin, old, new).into_val(&env),
    ));
}

#[test]
fn missing_duplicate_and_invalid_replacements_leave_membership_unchanged() {
    let env = Env::default();
    let (bridge, _, _, _) = setup_bridge(&env);
    let old = key(&env, 3);
    let new = key(&env, 4);
    assert_eq!(bridge.try_replace_relayer(&old, &new), Err(Ok(BridgeError::NotRelayer)));
    bridge.add_relayer(&old, &None);
    bridge.add_relayer(&new, &None);
    assert_eq!(bridge.try_replace_relayer(&old, &new), Err(Ok(BridgeError::Unauthorized)));
    assert_eq!(bridge.try_replace_relayer(&old, &old), Err(Ok(BridgeError::Unauthorized)));
    assert_eq!(bridge.try_replace_relayer(&old, &BytesN::from_array(&env, &[0; 32])),
        Err(Ok(BridgeError::InvalidPubkey)));
    assert!(bridge.query_is_relayer(&old));
    assert!(bridge.query_is_relayer(&new));
    env.mock_auths(&[]);
    assert!(bridge.try_replace_relayer(&old, &key(&env, 5)).is_err());
}
