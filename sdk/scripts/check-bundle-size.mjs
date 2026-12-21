#!/usr/bin/env node
/**
 * Bundle-size budget check for the SDK (#1285).
 *
 * For each entry in bundle-size.json, bundle its code with esbuild as a
 * browser app would (minified, ESM, tree-shaken), gzip it, and compare the
 * result with the entry's budget. Prints a Markdown table, appends it to the
 * GitHub job summary when $GITHUB_STEP_SUMMARY is set, and exits 1 when any
 * entry is over budget.
 *
 * Run from sdk/ after `npm run build`:  node scripts/check-bundle-size.mjs
 * Options: --config <file> (default bundle-size.json)
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const args = process.argv.slice(2);
const configFlag = args.indexOf('--config');
const configPath = resolve(configFlag >= 0 && args[configFlag + 1] ? args[configFlag + 1] : 'bundle-size.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const root = process.cwd();

if (!existsSync(join(root, 'dist', 'esm', 'index.js'))) {
  console.error('dist/esm/index.js is missing: run `npm run build` in sdk/ first.');
  process.exit(2);
}

// Paths passed to esbuild are relative to sdk/ so they never contain spaces
// (npx runs through a shell on Windows).
const work = '.size-check';
mkdirSync(work, { recursive: true });
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function bundle(entry, index) {
  const source = `${work}/entry-${index}.mjs`;
  const out = `${work}/entry-${index}.out.js`;
  writeFileSync(source, `${entry.code}\n`);
  try {
    execFileSync(
      npx,
      [
        '--yes',
        `esbuild@${config.esbuild}`,
        source,
        '--bundle',
        '--minify',
        '--format=esm',
        `--platform=${config.platform ?? 'browser'}`,
        ...(config.external ?? []).map((name) => `--external:${name}`),
        '--log-level=error',
        `--outfile=${out}`,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'], shell: process.platform === 'win32' },
    );
  } finally {
    rmSync(source, { force: true });
  }
  const code = readFileSync(out);
  return { minified: code.length, gzip: gzipSync(code, { level: 9 }).length };
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const rows = [];
let failed = false;
try {
  config.entries.forEach((entry, i) => {
    const size = bundle(entry, i);
    const over = size.gzip > entry.maxGzipBytes;
    failed ||= over;
    rows.push({ entry, size, over });
  });
} finally {
  rmSync(work, { recursive: true, force: true });
}

const table = [
  '### SDK bundle size',
  '',
  '| Entry | Minified | Min + gzip | Budget (gzip) | Used | |',
  '| --- | ---: | ---: | ---: | ---: | --- |',
  ...rows.map(({ entry, size, over }) =>
    `| ${entry.name} | ${kb(size.minified)} | ${kb(size.gzip)} (${size.gzip} B) | ${kb(entry.maxGzipBytes)} | ${Math.round((size.gzip / entry.maxGzipBytes) * 100)}% | ${over ? '❌ over budget' : '✅'} |`,
  ),
  '',
  ...rows.map(({ entry }) => `- **${entry.name}**: ${entry.description}`),
  '',
  `Bundled with esbuild ${config.esbuild} for \`${config.platform ?? 'browser'}\`` +
    (config.external?.length ? `, with ${config.external.map((e) => `\`${e}\``).join(', ')} left external` : '') +
    `. Budgets live in \`sdk/${configPath.split(/[\\/]/).pop()}\`.`,
  '',
].join('\n');

console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
if (failed) {
  console.error('One or more entries are over their bundle-size budget.');
  process.exit(1);
}
