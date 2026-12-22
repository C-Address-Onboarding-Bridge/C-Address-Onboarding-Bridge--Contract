const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkBudgets, fillBudgets } = require('./check-gas-budgets');

const results = (...rows) => ({
  benchmark_results: rows.map(([fn, variant, cpu, mem]) => ({ function: fn, variant, cpu_insns: cpu, mem_bytes: mem })),
});
const config = (budgets) => ({ headroom_percent: 10, budgets });

test('passes when every function is within its budget', () => {
  const out = checkBudgets(
    config({ 'commit_fund/default': { cpu_insns: 500_000, mem_bytes: 80_000 } }),
    results(['commit_fund', 'default', 500_000, 79_999]),
  );
  assert.deepStrictEqual(out.failures, []);
});

test('the failure names the function, the metric and the delta', () => {
  const out = checkBudgets(
    config({ 'reveal_fund/default': { cpu_insns: 1_000_000, mem_bytes: 100_000 } }),
    results(['reveal_fund', 'default', 1_050_000, 100_000]),
  );
  assert.deepStrictEqual(out.failures, [
    'reveal_fund/default: cpu_insns 1,050,000 is over its budget of 1,000,000 by +50,000 (+5.0%)',
  ]);
});

test('catches drift that stays under a percentage tolerance per PR', () => {
  // Four PRs each adding 3% (under benchmark.yml's 5% compare tolerance) end up 12.6% over.
  let cpu = 1_000_000;
  for (let i = 0; i < 4; i += 1) cpu = Math.round(cpu * 1.03);
  const out = checkBudgets(
    config({ 'fund_c_address/average': { cpu_insns: 1_100_000, mem_bytes: 1 } }),
    results(['fund_c_address', 'average', cpu, 1]),
  );
  assert.strictEqual(out.failures.length, 1);
  assert.match(out.failures[0], /^fund_c_address\/average: cpu_insns 1,125,509 is over its budget of 1,100,000 by \+25,509 \(\+2\.3%\)$/);
});

test('a benchmarked function without a budget fails', () => {
  const out = checkBudgets(config({}), results(['new_fn', 'default', 10, 20]));
  assert.strictEqual(out.failures.length, 1);
  assert.match(out.failures[0], /^new_fn\/default: no budget in gas-budgets\.json/);
});

test('null budgets and stale entries are notices, not failures', () => {
  const out = checkBudgets(
    config({ 'a/default': { cpu_insns: null, mem_bytes: null }, 'gone/default': { cpu_insns: 1, mem_bytes: 1 } }),
    results(['a', 'default', 10, 20]),
  );
  assert.deepStrictEqual(out.failures, []);
  assert.deepStrictEqual(out.notices, [
    'a/default: cpu_insns has no budget yet (measured 10)',
    'a/default: mem_bytes has no budget yet (measured 20)',
    'gone/default: budgeted but not benchmarked (renamed or removed?)',
  ]);
});

test('empty benchmark output is an error, not a silent pass', () => {
  assert.throws(() => checkBudgets(config({}), { benchmark_results: [] }), /empty/);
});

test('--fill sets only null budgets, with headroom, rounded up to 1,000', () => {
  const filled = fillBudgets(
    config({ 'a/default': { cpu_insns: null, mem_bytes: 5_000 } }),
    results(['a', 'default', 123_456, 9_999]),
  );
  assert.deepStrictEqual(filled.budgets['a/default'], { cpu_insns: 136_000, mem_bytes: 5_000 });
});

test('the committed budgets file lists every benchmark in tests/gas_benchmark.rs', () => {
  const root = path.join(__dirname, '..');
  const budgets = JSON.parse(fs.readFileSync(path.join(root, 'contracts/onboarding-bridge/gas-budgets.json'), 'utf8')).budgets;
  const source = fs.readFileSync(path.join(root, 'contracts/onboarding-bridge/tests/gas_benchmark.rs'), 'utf8');
  for (const name of source.matchAll(/function_name: "([^"]+)"/g)) {
    assert.ok(Object.keys(budgets).some((key) => key.startsWith(`${name[1]}/`)), `no budget for ${name[1]}`);
  }
});

test('CLI exits 1 and prints a GitHub error annotation on a breach', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-'));
  const budgetsPath = path.join(dir, 'budgets.json');
  const resultsPath = path.join(dir, 'results.json');
  fs.writeFileSync(budgetsPath, JSON.stringify(config({ 'x/default': { cpu_insns: 10, mem_bytes: 10 } })));
  fs.writeFileSync(resultsPath, JSON.stringify(results(['x', 'default', 11, 10])));
  let error;
  try {
    execFileSync(process.execPath, [path.join(__dirname, 'check-gas-budgets.js'), budgetsPath, resultsPath], { encoding: 'utf8' });
  } catch (e) {
    error = e;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(error, 'expected a non-zero exit');
  assert.strictEqual(error.status, 1);
  assert.match(error.stdout, /::error title=Gas budget exceeded::x\/default: cpu_insns 11 is over its budget of 10 by \+1 \(\+10\.0%\)/);
});
