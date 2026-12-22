const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readOutcomes, summary, issueTitle, openIssues } = require('./report-mutants');

const MISSED = 'contracts/onboarding-bridge/src/lib.rs:1250:17: replace * with + in calculate_fee';
const CAUGHT = 'contracts/onboarding-bridge/src/lib.rs:1252:9: replace calculate_fee -> Result<i128, BridgeError> with Ok(0)';

function outDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutants-'));
  for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`);
  return dir;
}

test('reads the cargo-mutants outcome files; missing files count as empty', () => {
  const dir = outDir({ 'caught.txt': [CAUGHT], 'missed.txt': [MISSED] });
  assert.deepStrictEqual(readOutcomes(dir), { caught: [CAUGHT], missed: [MISSED], timeout: [], unviable: [] });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the job summary lists every surviving mutant and the score', () => {
  const text = summary({ caught: [CAUGHT, CAUGHT, CAUGHT], missed: [MISSED], timeout: [], unviable: ['u'] });
  assert.match(text, /\| 3 \| 1 \| 0 \| 1 \| 75\.0% \|/);
  assert.match(text, /### Surviving mutants \(1\)/);
  assert.ok(text.includes(`- \`${MISSED}\``));
});

test('a clean run says so', () => {
  assert.match(summary({ caught: [CAUGHT], missed: [], timeout: [], unviable: [] }), /No surviving mutants\./);
});

test('opens one issue per new survivor and skips ones already tracked', () => {
  const other = MISSED.replace('* with +', '* with /');
  const calls = [];
  const run = (args, input) => {
    calls.push({ args, input });
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify([{ title: issueTitle(MISSED) }]);
    return '';
  };
  const [created, skipped] = openIssues([MISSED, other], { maxIssues: 20, runUrl: 'https://example.test/run/1', run });
  assert.deepStrictEqual(created, [issueTitle(other)]);
  assert.strictEqual(skipped, 1);
  const create = calls.find((c) => c.args[0] === 'issue' && c.args[1] === 'create');
  assert.ok(create.args.includes(issueTitle(other)));
  assert.match(create.input, /replace \* with \/ in calculate_fee/);
  assert.match(create.input, /https:\/\/example\.test\/run\/1/);
});

test('caps the number of issues per run', () => {
  const run = (args) => (args[1] === 'list' ? '[]' : '');
  const survivors = Array.from({ length: 5 }, (_, i) => `${MISSED} #${i}`);
  const [created, skipped] = openIssues(survivors, { maxIssues: 2, runUrl: '', run });
  assert.strictEqual(created.length, 2);
  assert.strictEqual(skipped, 3);
});

test('long mutant names give titles within GitHub limits', () => {
  assert.ok(issueTitle('x'.repeat(400)).length <= 240);
});
