#!/usr/bin/env node
/**
 * Gas-regression gate (#1279): compares the gas benchmark results with the
 * per-function budgets in contracts/onboarding-bridge/gas-budgets.json and
 * fails when any function goes over its budget.
 *
 *   node scripts/check-gas-budgets.js <gas-budgets.json> <benchmark_results.json>
 *   node scripts/check-gas-budgets.js <gas-budgets.json> <benchmark_results.json> --fill
 *
 * Failures (exit 1):
 *   - a measured cpu_insns or mem_bytes above its budget; the message names the
 *     function and the delta;
 *   - a benchmarked function with no budget entry, so new functions can't slip
 *     in unbudgeted.
 * Reported, not failing: budgets still null (not measured yet) and budget
 * entries no benchmark produced (renamed or removed benchmarks).
 *
 * --fill writes measured * (1 + headroom_percent/100), rounded up to a
 * multiple of 1,000, into every null budget and leaves set budgets alone.
 * Raising a set budget is a deliberate edit to the file; see docs/gas-budgets.md.
 */
'use strict';

const fs = require('node:fs');

const METRICS = ['cpu_insns', 'mem_bytes'];

function keyOf(result) {
  return `${result.function}/${result.variant}`;
}

function formatDelta(measured, budget) {
  const delta = measured - budget;
  const percent = budget > 0 ? ` (+${((delta / budget) * 100).toFixed(1)}%)` : '';
  return `+${delta.toLocaleString('en-US')}${percent}`;
}

/**
 * Checks `results` (the benchmark JSON) against `config` (the budgets file).
 * Returns { failures, notices } as arrays of human-readable lines.
 */
function checkBudgets(config, results) {
  const budgets = config.budgets || {};
  const rows = results.benchmark_results;
  if (!Array.isArray(rows)) throw new Error('benchmark results have no benchmark_results array');
  if (rows.length === 0) throw new Error('benchmark results are empty: nothing to check');

  const failures = [];
  const notices = [];
  const seen = new Set();
  for (const row of rows) {
    const key = keyOf(row);
    seen.add(key);
    const budget = budgets[key];
    if (!budget) {
      failures.push(`${key}: no budget in gas-budgets.json (measured cpu_insns ${row.cpu_insns.toLocaleString('en-US')}, mem_bytes ${row.mem_bytes.toLocaleString('en-US')}); add one`);
      continue;
    }
    for (const metric of METRICS) {
      const limit = budget[metric];
      const measured = row[metric];
      if (limit === null || limit === undefined) {
        notices.push(`${key}: ${metric} has no budget yet (measured ${measured.toLocaleString('en-US')})`);
      } else if (measured > limit) {
        failures.push(`${key}: ${metric} ${measured.toLocaleString('en-US')} is over its budget of ${limit.toLocaleString('en-US')} by ${formatDelta(measured, limit)}`);
      }
    }
  }
  for (const key of Object.keys(budgets)) {
    if (!seen.has(key)) notices.push(`${key}: budgeted but not benchmarked (renamed or removed?)`);
  }
  return { failures, notices };
}

/** Returns a copy of `config` with null budgets filled from `results`. */
function fillBudgets(config, results) {
  const headroom = 1 + (config.headroom_percent ?? 10) / 100;
  const next = JSON.parse(JSON.stringify(config));
  next.budgets = next.budgets || {};
  for (const row of results.benchmark_results) {
    const entry = (next.budgets[keyOf(row)] ||= { cpu_insns: null, mem_bytes: null });
    for (const metric of METRICS) {
      if (entry[metric] === null || entry[metric] === undefined) {
        entry[metric] = Math.ceil((row[metric] * headroom) / 1000) * 1000;
      }
    }
  }
  return next;
}

function main(argv) {
  const [budgetsPath, resultsPath] = argv.filter((a) => !a.startsWith('--'));
  if (!budgetsPath || !resultsPath) {
    console.error('usage: check-gas-budgets.js <gas-budgets.json> <benchmark_results.json> [--fill]');
    return 2;
  }
  const config = JSON.parse(fs.readFileSync(budgetsPath, 'utf8'));
  const results = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));

  if (argv.includes('--fill')) {
    fs.writeFileSync(budgetsPath, `${JSON.stringify(fillBudgets(config, results), null, 2)}\n`);
    console.log(`filled null budgets in ${budgetsPath}`);
    return 0;
  }

  const { failures, notices } = checkBudgets(config, results);
  for (const line of notices) console.log(`notice: ${line}`);
  if (failures.length > 0) {
    for (const line of failures) console.log(`::error title=Gas budget exceeded::${line}`);
    console.log(`\n${failures.length} gas budget failure(s). If an increase is intended, raise the budget in ${budgetsPath} in this PR and explain why (docs/gas-budgets.md).`);
    return 1;
  }
  console.log(`gas budgets OK: ${results.benchmark_results.length} benchmarks checked`);
  return 0;
}

module.exports = { checkBudgets, fillBudgets };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
