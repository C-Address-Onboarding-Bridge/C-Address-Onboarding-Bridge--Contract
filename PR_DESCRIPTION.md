## Summary

- Add a `query_config` snapshot and a read-only `query_simulate_fund` fee breakdown.
- Add atomic batch timelock claims with a 25-entry limit and benchmarks for batches of 1, 10, and 25.
- Add linear timelock vesting with partial claims and refunds of unclaimed amounts; document the design in ADR-008.

## Validation

- `git diff --check` passes.
- Rust checks and remote CI workflows were not run: the Rust toolchain is unavailable, and this branch has not been submitted as a PR.

Closes C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge--Contract#1236
Closes C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge--Contract#1235
Closes C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge--Contract#1234
Closes C-Address-Onboarding-Bridge/C-Address-Onboarding-Bridge--Contract#1233
