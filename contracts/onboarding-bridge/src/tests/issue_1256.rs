use super::*;
use crate::AssetMetadata;
use soroban_sdk::String;

#[test]
fn legacy_add_optional_metadata_update_and_removal() {
    let env = Env::default();
    let (bridge, _, asset, _) = setup_bridge(&env);
    assert_eq!(bridge.query_asset_metadata(&asset), None);
    let metadata = AssetMetadata { symbol: String::from_str(&env, "USDC"), decimals: 7 };
    bridge.add_asset_with_metadata(&asset, &Some(metadata.clone()), &None);
    assert_eq!(bridge.query_asset_metadata(&asset), Some(metadata));
    let updated = AssetMetadata { symbol: String::from_str(&env, "USD"), decimals: 6 };
    bridge.set_asset_metadata(&asset, &Some(updated.clone()));
    assert_eq!(bridge.query_asset_metadata(&asset), Some(updated));
    bridge.set_asset_metadata(&asset, &None);
    assert_eq!(bridge.query_asset_metadata(&asset), None);
    bridge.add_asset_with_metadata(&asset, &None, &None);
    assert!(bridge.query_is_asset_whitelisted(&asset));
}

#[test]
fn invalid_metadata_rolls_back_asset_add_and_removal_clears_metadata() {
    let env = Env::default();
    let (bridge, _, asset, _) = setup_bridge(&env);
    let unknown = Address::generate(&env);
    for (symbol, decimals) in [("", 7), ("ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567", 7), ("TOK", 19)] {
        let value = Some(AssetMetadata { symbol: String::from_str(&env, symbol), decimals });
        assert_eq!(bridge.try_add_asset_with_metadata(&unknown, &value, &None), Err(Ok(BridgeError::InvalidAmount)));
        assert!(!bridge.query_is_asset_whitelisted(&unknown));
    }
    let value = Some(AssetMetadata { symbol: String::from_str(&env, "TOK"), decimals: 18 });
    bridge.set_asset_metadata(&asset, &value);
    bridge.remove_asset(&asset, &None);
    bridge.add_asset(&asset, &None);
    assert_eq!(bridge.query_asset_metadata(&asset), None);
    env.mock_auths(&[]);
    assert!(bridge.try_set_asset_metadata(&asset, &value).is_err());
}
