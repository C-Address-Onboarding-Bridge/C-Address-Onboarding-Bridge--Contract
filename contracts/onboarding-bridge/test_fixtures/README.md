# Contract test fixtures

`contract.wasm` — Soroban SDK 22.0.1's tiny doctest contract. It is a valid,
uploadable WASM, and the upgrade tests that only exercise the bookkeeping
around `upgrade` / `schedule_upgrade` / `execute_upgrade` (hash checks,
timelock boundaries, emitted events) use it so they stay independent of any
prior build and of the caller's `CARGO_TARGET_DIR`.

`onboarding_bridge.wasm` — a release build of **this crate**, consumed by
`test_execute_upgrade_to_built_contract_keeps_storage_usable`, which upgrades
the bridge to its own (new) code and then keeps using the contract's storage
and entry points. Regenerate it with:

```sh
cargo build --release --target wasm32-unknown-unknown -p onboarding-bridge
cp target/wasm32-unknown-unknown/release/onboarding_bridge.wasm \
   contracts/onboarding-bridge/test_fixtures/onboarding_bridge.wasm
sha256sum contracts/onboarding-bridge/test_fixtures/onboarding_bridge.wasm
```

The fixture is deliberately **not tracked**: `.gitignore`'s blanket `*.wasm`
rule keeps build artifacts out of the repository, and nothing in the build
requires the file to exist. The test reads it at runtime relative to the
crate's manifest directory and skips its real-contract assertions (with a
one-line log) whenever the file is missing, is still a copy of the doctest
placeholder, or its SHA-256 does not equal
`EXPECTED_BRIDGE_WASM_SHA256` in `src/tests.rs`. After regenerating the
fixture, record the `sha256sum` output in that constant so the gated
assertions actually run.

`contract.wasm` itself is tracked; it predates the blanket ignore rule and is
referenced through `include_bytes!`, so it must stay in the repository.
