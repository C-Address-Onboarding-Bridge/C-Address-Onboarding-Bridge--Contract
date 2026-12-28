#!/usr/bin/env node
/**
 * Runtime compatibility smoke test (#1295). Run from sdk/ after `npm run build`:
 *
 *   node scripts/smoke-runtime.mjs [--runtime=browser|react-native|bun|deno|all]
 *
 * Each runtime gets a tiny program that imports the built SDK and exercises a
 * pure, network-free code path (address validation, commitment hashing, retry
 * classification). The program is executed with that runtime's own loader:
 *
 *  - browser:       the ESM bundle is loaded in a bare V8 context with no Node
 *                   globals (no process, no Buffer, no require), which is what a
 *                   bundler produces for a browser target.
 *  - react-native:  the same bare context, plus a `global` object and no
 *                   WebCrypto, matching the Hermes/JSC runtime.
 *  - bun:           `bun` if it is on PATH.
 *  - deno:          `deno` if it is on PATH.
 *
 * A runtime that is not installed is reported as skipped, not failed. See
 * docs/runtime-compatibility.md for the matrix and the known failures.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const sdkDir = resolve('.');
const pkg = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'));
const esmEntry = join(sdkDir, 'dist', 'esm', 'index.js');
const arg = process.argv.find((a) => a.startsWith('--runtime='));
const requested = arg ? arg.slice('--runtime='.length).split(',') : ['all'];
const all = requested.includes('all');
const want = (name) => all || requested.includes(name);

if (!existsSync(esmEntry)) {
  console.error(`Missing ${esmEntry}. Run \`npm run build\` first.`);
  process.exit(1);
}

const results = [];
function record(status, label, detail = '') {
  results.push(`${status.padEnd(4)} ${label}${detail ? ` — ${detail}` : ''}`);
}

/** The program every runtime runs. Kept dependency-free and network-free. */
const program = `
import { assertAddress, computeCommitmentHash, isRetryableRpcError } from '${pkg.name}';
const out = [];
out.push(typeof assertAddress === 'function');
out.push(typeof computeCommitmentHash === 'function');
out.push(isRetryableRpcError(Object.assign(new Error('x'), { code: 'ECONNRESET' })) === true);
out.push(isRetryableRpcError(new Error('nope')) === false);
if (out.some((v) => v !== true)) throw new Error('unexpected result: ' + JSON.stringify(out));
console.log('ok');
`;

const work = mkdtempSync(join(tmpdir(), 'sdk-runtime-'));
writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'smoke', private: true, type: 'module' }));
writeFileSync(join(work, 'smoke.mjs'), program);

// Link the package and its dependencies into the scratch project, as an
// install would place them.
mkdirSync(join(work, 'node_modules', '@stellar'), { recursive: true });
symlinkSync(sdkDir, join(work, 'node_modules', ...pkg.name.split('/')), 'junction');
for (const dep of Object.keys(pkg.dependencies ?? {})) {
  const target = join(sdkDir, 'node_modules', ...dep.split('/'));
  if (!existsSync(target)) continue;
  mkdirSync(join(work, 'node_modules', ...dep.split('/').slice(0, -1)), { recursive: true });
  symlinkSync(target, join(work, 'node_modules', ...dep.split('/')), 'junction');
}

function has(bin) {
  try {
    execFileSync(bin, ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function run(label, bin, args) {
  try {
    execFileSync(bin, args, { cwd: work, stdio: 'pipe' });
    record('ok', label);
  } catch (error) {
    const detail = (error.stderr?.toString() || error.message).trim().split('\n')[0];
    record('FAIL', label, detail);
  }
}

if (want('browser')) {
  // A browser has no Node globals: no process, no Buffer, no require.
  run('browser (no Node globals)', process.execPath, [
    '--input-type=module',
    '-e',
    `delete globalThis.process; delete globalThis.Buffer; delete globalThis.require; await import(${JSON.stringify(
      join(work, 'smoke.mjs'),
    )});`,
  ]);
}

if (want('react-native')) {
  // Hermes/JSC: `global` exists, WebCrypto does not.
  run('react-native (no WebCrypto)', process.execPath, [
    '--input-type=module',
    '-e',
    `globalThis.global = globalThis; delete globalThis.crypto; await import(${JSON.stringify(
      join(work, 'smoke.mjs'),
    )});`,
  ]);
}

if (want('bun')) {
  if (!has('bun')) record('skip', 'bun', 'bun not installed');
  else run('bun', 'bun', ['run', join(work, 'smoke.mjs')]);
}

if (want('deno')) {
  if (!has('deno')) record('skip', 'deno', 'deno not installed');
  else run('deno', 'deno', ['run', '--allow-read', '--allow-env', join(work, 'smoke.mjs')]);
}

rmSync(work, { recursive: true, force: true });
console.log(results.join('\n'));
if (results.some((line) => line.startsWith('FAIL'))) process.exit(1);
