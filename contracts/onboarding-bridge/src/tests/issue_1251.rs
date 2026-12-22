use super::*;

fn payout(env: &Env, bridge: &crate::OnboardingBridgeClient<'_>, asset: &Address,
    target: &Address, signer: &SigningKey, hash_byte: u8, amount: i128) {
    let tx_hash = BytesN::from_array(env, &[hash_byte; 32]);
    let nonce = crate::derive_crosschain_nonce(env, 1, &tx_hash);
    let mut payload = Bytes::from_slice(env, crate::CROSSCHAIN_DOMAIN_TAG);
    payload.append(&env.ledger().network_id());
    for address in [&bridge.address] {
        let name = address.to_string();
        let mut bytes = [0u8; 64];
        name.copy_into_slice(&mut bytes[..name.len() as usize]);
        let hash: Bytes = env.crypto().sha256(&Bytes::from_slice(env, &bytes[..name.len() as usize])).into();
        payload.append(&hash);
    }
    payload.extend_from_array(&1u32.to_be_bytes());
    payload.append(&tx_hash.clone().into());
    for address in [target, asset] {
        let name = address.to_string();
        let mut bytes = [0u8; 64];
        name.copy_into_slice(&mut bytes[..name.len() as usize]);
        let hash: Bytes = env.crypto().sha256(&Bytes::from_slice(env, &bytes[..name.len() as usize])).into();
        payload.append(&hash);
    }
    payload.extend_from_array(&amount.to_be_bytes());
    payload.append(&nonce.into());
    let digest = env.crypto().sha256(&payload);
    let sig = crate::RelayerSig {
        pubkey: BytesN::from_array(env, signer.verifying_key().as_bytes()),
        signature: BytesN::from_array(env, &signer.sign(&digest.to_array()).to_bytes()),
    };
    bridge.fund_c_address_crosschain(&1, &tx_hash, target, asset, &amount, &Vec::from_array(env, [sig]));
}

fn low_events(env: &Env, bridge: &Address, asset: &Address) -> u32 {
    env.events().all().iter().filter(|(contract, topics, _)| {
        contract == bridge && *topics == ("ReserveLow", asset.clone()).into_val(env)
    }).count() as u32
}

#[test]
fn crossing_emits_once_and_refill_rearms() {
    let env = Env::default();
    let (bridge, _, asset, admin) = setup_bridge(&env);
    let target = Address::generate(&env);
    let signer = SigningKey::from_bytes(&[11; 32]);
    bridge.add_relayer(&BytesN::from_array(&env, signer.verifying_key().as_bytes()), &None);
    bridge.set_relayer_threshold(&1, &None);
    mint_tokens(&env, &asset, &admin, 2_000);
    bridge.fund_crosschain_reserve(&asset, &1_000, &None);
    bridge.set_reserve_low_watermark(&asset, &500);
    payout(&env, &bridge, &asset, &target, &signer, 1, 500);
    assert_eq!(low_events(&env, &bridge.address, &asset), 0); // equality is not below
    payout(&env, &bridge, &asset, &target, &signer, 2, 100);
    assert_eq!(low_events(&env, &bridge.address, &asset), 1);
    payout(&env, &bridge, &asset, &target, &signer, 3, 100);
    assert_eq!(low_events(&env, &bridge.address, &asset), 1);
    bridge.fund_crosschain_reserve(&asset, &500, &None);
    payout(&env, &bridge, &asset, &target, &signer, 4, 400);
    assert_eq!(low_events(&env, &bridge.address, &asset), 2);
    let event = env.events().all().iter().find(|(_, topics, data)| {
        *topics == ("ReserveLow", asset.clone()).into_val(&env)
            && *data == (400i128, 500i128).into_val(&env)
    });
    assert!(event.is_some());
}

#[test]
fn watermark_defaults_to_disabled_and_rejects_negative_or_unauthorized_configuration() {
    let env = Env::default();
    let (bridge, _, asset, _) = setup_bridge(&env);
    assert_eq!(bridge.query_reserve_low_watermark(&asset), 0);
    assert_eq!(bridge.try_set_reserve_low_watermark(&asset, &-1), Err(Ok(BridgeError::InvalidAmount)));
    bridge.set_reserve_low_watermark(&asset, &10);
    bridge.set_reserve_low_watermark(&asset, &0);
    assert_eq!(bridge.query_reserve_low_watermark(&asset), 0);
    env.mock_auths(&[]);
    assert!(bridge.try_set_reserve_low_watermark(&asset, &10).is_err());
}
