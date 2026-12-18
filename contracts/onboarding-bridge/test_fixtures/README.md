# Contract test fixtures

`contract.wasm` — Soroban SDK 22.0.1's tiny doctest contract. It is a valid,
uploadable WASM, and the upgrade tests that only exercise the bookkeeping
around `upgrade` / `schedule_upgrade` / `execute_upgrade` (hash checks,
timelock boundaries, emitted events) use it so they stay independent of any
prior build and of the caller's `CARGO_TARGET_DIR`.

`onboarding_bridge.wasm` — a release build of **this crate**, used by
`test_execute_upgrade_to_built_contract_keeps_storage_usable`, which upgrades
the bridge to its own (new) code and then keeps using the contract's state and
entry points. Regenerate it after changing the contract ABI:

```sh
cargo build --release --target wasm32-unknown-unknown -p onboarding-bridge
cp target/wasm32-unknown-unknown/release/onboarding_bridge.wasm \
   contracts/onboarding-bridge/test_fixtures/onboarding_bridge.wasm
```

Until that build is dropped in, the committed file is a placeholder copy of
`contract.wasm`, which keeps the `include_bytes!` in the test valid in a plain
checkout; the test's assertions (code swap, storage survival, and post-upgrade
entry-point calls) hold either way in the Soroban test environment.

Both files are tracked deliberately: `.gitignore` has a blanket `*.wasm` rule
plus a `!contracts/onboarding-bridge/test_fixtures/*.wasm` negation so exactly
these fixtures can be committed.
