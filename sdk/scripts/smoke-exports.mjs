#!/usr/bin/env node
/**
 * Smoke test for the dual ESM/CJS package (#1283). Run from sdk/ after
 * `npm run build`:  node scripts/smoke-exports.mjs [--skip-vite]
 *
 * Links this package into a scratch project (as `npm install` would) and checks:
 *  1. Node ESM: named and namespace imports; one module instance shared with require().
 *  2. Node CJS: require() of the package.
 *  3. Deep imports that worked before "exports" existed: pkg/dist/<file> and pkg/dist/<file>.js.
 *  4. Types resolve, under moduleResolution node16 (ESM and CJS files), bundler and node10.
 *  5. Vite resolves the package: an SSR build of an app that imports it, then
 *     running the built output. With --vite-browser, also a browser build; that
 *     fails while the SDK imports Node's `crypto` (being replaced in #1362).
 * Exits 1 on the first failure.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const sdkDir = resolve('.');
const pkg = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8'));
const name = pkg.name;
const skipVite = process.argv.includes('--skip-vite');
const viteBrowser = process.argv.includes('--vite-browser');
const tsc = createRequire(join(sdkDir, 'package.json')).resolve('typescript/bin/tsc');

const work = mkdtempSync(join(tmpdir(), 'sdk-smoke-'));
const results = [];
function check(label, fn) {
  try {
    fn();
    results.push(`ok   ${label}`);
  } catch (error) {
    results.push(`FAIL ${label}`);
    console.log(results.join('\n'));
    console.error(error.stdout?.toString() || '', error.stderr?.toString() || '', error.message);
    rmSync(work, { recursive: true, force: true });
    process.exit(1);
  }
}
const run = (file, args = [], options = {}) => execFileSync(file, args, { cwd: work, stdio: 'pipe', ...options }).toString();
const write = (file, text) => writeFileSync(join(work, file), text);

try {
  mkdirSync(join(work, 'node_modules', '@stellar'), { recursive: true });
  symlinkSync(sdkDir, join(work, 'node_modules', ...name.split('/')), 'junction');
  // The package's own dependencies, as an install would place them.
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    const target = join(sdkDir, 'node_modules', ...dep.split('/'));
    mkdirSync(join(work, 'node_modules', ...dep.split('/').slice(0, -1)), { recursive: true });
    symlinkSync(target, join(work, 'node_modules', ...dep.split('/')), 'junction');
  }
  write('package.json', JSON.stringify({ name: 'smoke', private: true, type: 'module' }));

  write('esm.mjs', `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { OnboardingBridgeSDK, isRetryableRpcError, computeCommitmentHash } from '${name}';
import * as all from '${name}';
import * as retryDeep from '${name}/dist/retry.js';
assert.equal(typeof OnboardingBridgeSDK, 'function');
assert.equal(isRetryableRpcError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true);
assert.equal(typeof computeCommitmentHash, 'function');
assert.equal(all.OnboardingBridgeSDK, OnboardingBridgeSDK);
assert.equal(typeof retryDeep.withRetry, 'function');
const require = createRequire(import.meta.url);
assert.equal(require('${name}').OnboardingBridgeSDK, OnboardingBridgeSDK, 'import and require must share one instance');
`);
  check('Node ESM: named, namespace and deep imports; same instance as require()', () => run(process.execPath, ['esm.mjs']));

  write('cjs.cjs', `
const assert = require('node:assert/strict');
const sdk = require('${name}');
assert.equal(typeof sdk.OnboardingBridgeSDK, 'function');
assert.equal(typeof sdk.isRetryableRpcError, 'function');
assert.equal(typeof require('${name}/dist/retry').withRetry, 'function');
assert.equal(typeof require('${name}/dist/retry.js').withRetry, 'function');
assert.equal(require('${name}/package.json').name, '${name}');
`);
  check('Node CJS: require(); deep requires with and without .js; package.json', () => run(process.execPath, ['cjs.cjs']));

  // A misuse that only errors when the real types are found; if they resolved
  // to \`any\`, the @ts-expect-error itself would fail.
  const typesBody = `
const config: BridgeConfig = { contractId: 'C', rpcUrl: 'https://rpc.example', networkPassphrase: 'p' };
export const sdk = new OnboardingBridgeSDK(config);
export const retryable: boolean = isRetryableRpcError(new Error('x'));
// @ts-expect-error contractId is required
new OnboardingBridgeSDK({ rpcUrl: 'x', networkPassphrase: 'y' });
`;
  write('types-esm.mts', `import { OnboardingBridgeSDK, isRetryableRpcError, type BridgeConfig } from '${name}';\n${typesBody}`);
  write('types-cjs.cts', `import sdkModule = require('${name}');\nconst { OnboardingBridgeSDK, isRetryableRpcError } = sdkModule;\ntype BridgeConfig = sdkModule.BridgeConfig;\n${typesBody}`);
  write('types-bundler.ts', `import { OnboardingBridgeSDK, isRetryableRpcError, type BridgeConfig } from '${name}';\n${typesBody}`);
  write('types-node10.ts', `import { OnboardingBridgeSDK, isRetryableRpcError, BridgeConfig } from '${name}';\n${typesBody}`);
  const tsconfig = (compilerOptions, files) =>
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [], ...compilerOptions }, files });
  write('tsconfig.node16.json', tsconfig({ module: 'node16', moduleResolution: 'node16' }, ['types-esm.mts', 'types-cjs.cts']));
  write('tsconfig.bundler.json', tsconfig({ module: 'esnext', moduleResolution: 'bundler' }, ['types-bundler.ts']));
  write('tsconfig.node10.json', tsconfig({ module: 'commonjs', moduleResolution: 'node10', esModuleInterop: true }, ['types-node10.ts']));
  for (const mode of ['node16', 'bundler', 'node10']) {
    check(`Types resolve (moduleResolution ${mode}${mode === 'node16' ? ': .mts and .cts' : ''})`, () => run(process.execPath, [tsc, '-p', `tsconfig.${mode}.json`]));
  }

  if (!skipVite) {
    write('index.html', '<!doctype html><script type="module" src="/main.js"></script>');
    write('main.js', `import { isRetryableRpcError, OnboardingBridgeSDK } from '${name}';\nconsole.log(isRetryableRpcError(new Error('timeout')), typeof OnboardingBridgeSDK);\n`);
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const vite = (...args) => run(npx, ['--yes', 'vite@5.4.11', 'build', '--logLevel', 'error', ...args], { shell: process.platform === 'win32' });
    check('Vite: SSR build of an app importing the package, and the built app runs', () => {
      vite('--ssr', 'main.js', '--outDir', 'dist-ssr');
      const out = run(process.execPath, ['dist-ssr/main.js']).trim();
      if (out !== 'true function') throw new Error(`unexpected output from the Vite build: ${out}`);
    });
    if (viteBrowser) check('Vite: browser build of an app importing the package', () => vite());
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(results.join('\n'));
