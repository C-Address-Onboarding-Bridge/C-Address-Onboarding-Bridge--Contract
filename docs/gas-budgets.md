# Gas budgets

`contracts/onboarding-bridge/gas-budgets.json` sets a ceiling for the CPU
instructions (`cpu_insns`) and memory (`mem_bytes`) of every function that
`tests/gas_benchmark.rs` measures. The **Check per-function gas budgets** step
in `.github/workflows/benchmark.yml` runs `scripts/check-gas-budgets.js` on
every PR and push to `main`, and fails when:

- a function goes over its budget. The error names the function, the metric
  and the delta, for example
  `reveal_fund/default: cpu_insns 1,050,000 is over its budget of 1,000,000 by +50,000 (+5.0%)`;
- a benchmark has no budget entry at all (add one with the new benchmark).

The existing step that compares against the previous run only catches a jump
of more than 5% in a single PR. A run of smaller increases can still add up
across PRs; the budgets stop that, because each one is an absolute number that
only changes when someone edits it.

## Raising a budget

1. Make sure the increase is intended: compare the `benchmark-results` artifact
   of your PR with `main`'s.
2. In the **same PR**, set the new value in `gas-budgets.json`. Leave the usual
   headroom (`headroom_percent`, 10%) over the new measurement.
3. Say in the PR description which function went up, by how much and why.
   Reviewers treat a changed budget like changed code.

Lowering a budget after an optimisation works the same way and is always welcome.

## Adding a benchmark

Add the `<function>/<variant>` key to `gas-budgets.json` in the PR that adds the
benchmark. A `null` value is reported (not enforced) until it is filled in.
To fill every `null` from a run (measured value plus headroom, rounded up to a
multiple of 1,000):

```bash
cargo test -p onboarding-bridge --features testutils --test gas_benchmark -- --nocapture > benchmark_output.txt
# extract the JSON between the ===BENCHMARK_JSON_BEGIN/END=== markers into benchmark_results.json
node scripts/check-gas-budgets.js contracts/onboarding-bridge/gas-budgets.json benchmark_results.json --fill
```

Values that are already set are left alone by `--fill`.
