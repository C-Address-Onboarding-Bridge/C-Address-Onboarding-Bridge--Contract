#!/usr/bin/env node
/**
 * Reports a cargo-mutants run (#1273): writes the outcome and every surviving
 * ("missed") mutant to the GitHub job summary and, with --open-issues, opens
 * one follow-up issue per survivor that doesn't already have one.
 *
 *   node scripts/report-mutants.js <mutants.out dir> [--open-issues] [--max-issues N]
 *
 * Issues are opened with the `gh` CLI (GH_TOKEN from the workflow) and found
 * again by their title, so nightly runs don't duplicate them.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const LABEL = 'mutation-testing';

function readList(dir, name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** Reads the outcome files cargo-mutants writes into mutants.out/. */
function readOutcomes(dir) {
  return {
    caught: readList(dir, 'caught.txt'),
    missed: readList(dir, 'missed.txt'),
    timeout: readList(dir, 'timeout.txt'),
    unviable: readList(dir, 'unviable.txt'),
  };
}

/** Title of the follow-up issue for one surviving mutant. */
function issueTitle(mutant) {
  const title = `Surviving mutant: ${mutant}`;
  return title.length > 240 ? `${title.slice(0, 237)}...` : title;
}

function issueBody(mutant, runUrl) {
  return [
    'The nightly mutation run (`cargo mutants`, scoped by `.cargo/mutants.toml` to fee and authorization code) applied this change and **every test still passed**:',
    '',
    '```',
    mutant,
    '```',
    '',
    'So no test pins this behaviour down. Add or tighten a test that fails with the mutant applied (`cargo mutants -p onboarding-bridge --features testutils --file <file> --re "<function>"` reproduces it), then close this issue.',
    '',
    runUrl ? `Found by ${runUrl}` : '',
  ].join('\n');
}

/** Markdown for the job summary. */
function summary(outcomes) {
  const { caught, missed, timeout, unviable } = outcomes;
  const tested = caught.length + missed.length + timeout.length;
  const score = tested > 0 ? `${((caught.length / tested) * 100).toFixed(1)}%` : 'n/a';
  const lines = [
    '## Mutation testing: fee and authorization logic',
    '',
    '| Caught | Missed | Timeout | Unviable | Score |',
    '|---:|---:|---:|---:|---:|',
    `| ${caught.length} | ${missed.length} | ${timeout.length} | ${unviable.length} | ${score} |`,
    '',
  ];
  if (missed.length === 0) {
    lines.push('No surviving mutants.');
  } else {
    lines.push(`### Surviving mutants (${missed.length})`, '', 'Each is a change to fee or auth code that no test detected:', '');
    for (const mutant of missed) lines.push(`- \`${mutant.replace(/`/g, "'")}\``);
  }
  if (timeout.length > 0) {
    lines.push('', `### Timed out (${timeout.length})`, '');
    for (const mutant of timeout) lines.push(`- \`${mutant.replace(/`/g, "'")}\``);
  }
  return `${lines.join('\n')}\n`;
}

function gh(args, input) {
  return execFileSync('gh', args, { encoding: 'utf8', input });
}

/** Opens issues for survivors without one; returns [created, existing]. */
function openIssues(missed, { maxIssues, runUrl, run = gh }) {
  try {
    run(['label', 'create', LABEL, '--color', 'B60205', '--description', 'Surviving cargo-mutants mutant', '--force']);
  } catch {
    // Label creation is best-effort: issues still open without it.
  }
  const existing = new Set(
    JSON.parse(run(['issue', 'list', '--state', 'all', '--search', 'Surviving mutant: in:title', '--limit', '1000', '--json', 'title']))
      .map((issue) => issue.title),
  );
  const created = [];
  for (const mutant of missed) {
    const title = issueTitle(mutant);
    if (existing.has(title)) continue;
    if (created.length >= maxIssues) break;
    run(['issue', 'create', '--title', title, '--label', LABEL, '--body-file', '-'], issueBody(mutant, runUrl));
    created.push(title);
  }
  return [created, missed.length - created.length];
}

function main(argv) {
  const dir = argv.find((a) => !a.startsWith('--'));
  if (!dir) {
    console.error('usage: report-mutants.js <mutants.out dir> [--open-issues] [--max-issues N]');
    return 2;
  }
  const outcomes = readOutcomes(dir);
  const text = summary(outcomes);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(text);

  if (argv.includes('--open-issues') && outcomes.missed.length > 0) {
    const maxIndex = argv.indexOf('--max-issues');
    const maxIssues = maxIndex !== -1 ? Number(argv[maxIndex + 1]) : 20;
    const runUrl = process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : '';
    const [created, skipped] = openIssues(outcomes.missed, { maxIssues, runUrl });
    console.log(`opened ${created.length} follow-up issue(s); ${skipped} survivor(s) already tracked or over the limit`);
  }
  return 0;
}

module.exports = { readOutcomes, summary, issueTitle, issueBody, openIssues };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
