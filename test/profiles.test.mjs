import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { parseArguments } from '../src/cli.mjs';
import { offerRedemption } from '../src/redemption.mjs';

const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
const fixture = new URL('fixtures/credits.json', import.meta.url).pathname;

test('status fits on one line without terminal commands or IDs', () => {
  const result = execFileSync(process.execPath, [cli, '--status', '--color', 'always',
    '--input', fixture, '--now', '2026-07-13T23:25:36Z', '--timezone', 'UTC',
  ], { encoding: 'utf8' });
  assert.equal(result, '5h 80% · Weekly 80% ! · 3 resets · 5-hour resets in 3h 34m\n');
});

test('display and profile controls reject ambiguous requests', () => {
  for (const name of ['..', '../other', '/tmp/name', 'a b', 'a'.repeat(33), 'a\n', 'Name', '-f']) {
    assert.throws(() => parseArguments(['--profile', name]), /--profile/);
  }
  for (const flags of [
    ['--profile', 'work', '--auth-file', 'name'],
    ['--profile', 'work', '--history-file', 'history'],
    ['--status', '--format', 'json'], ['--status', '--show-ids'],
    ['--menu-bar', '--status'], ['--menu-bar', '--input', '-'],
    ['--history', '--menu-bar'], ['--notify'], ['--thresholds', '50'],
  ]) assert.throws(() => parseArguments(flags));
});

test('status, named profiles and menu never open a redemption prompt', async () => {
  const report = {
    checkedAt: new Date(1000),
    nextSavedReset: { id: 'fake' },
    recommendation: { action: 'USE_NOW', recommendedAt: new Date(1000) },
  };
  for (const options of [{ status: true }, { profile: 'work' }, { menuBar: true }]) {
    const result = await offerRedemption(report, options, {
      input: { isTTY: true }, terminal: { isTTY: true },
      ask: async () => assert.fail('Unexpected approval prompt'),
    });
    assert.equal(result.status, 'not_offered');
  }
});

test('profiles use isolated app-server homes and never mix saved history or override the default session', () => {
  const directory = mkdtempSync(join(tmpdir(), 'codexresets-profiles-'));
  const env = {
    ...process.env, CODEX_HOME: directory, CODEX_AUTH_FILE: '', CODEX_HISTORY_FILE: '',
    PATH: [directory, process.env.PATH].join(delimiter),
  };
  const mock = join(directory, 'codex');
  writeFileSync(mock, `#!/usr/bin/env node
const rl = require('node:readline').createInterface({input: process.stdin});
const path = require('node:path');
const used = { work: 40, home: 20 }[path.basename(process.env.CODEX_HOME)] ?? 10;
rl.on('line', line => {
  const command = JSON.parse(line);
  if (command.method === 'initialize') console.log(JSON.stringify({id: 1, result: {}}));
  else if (command.method === 'account/rateLimits/read') console.log(JSON.stringify({
    id: 2, result: { rateLimits: { secondary: {
      usedPercent: used, windowDurationMins: 10080, resetsAt: Date.now() + 86400000
    } } }
  }));
  else if (command.method !== 'initialized') process.exit(1);
});
`, { mode: 0o755 });
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
  const file = (name) => join(directory, 'codexresets-profiles', name, 'codexresets-history.json');
  assert.match(run('--profile', 'work', '--record', '--status'), /^work · Weekly 60%/);
  assert.match(run('--profile', 'home', '--record', '--status'), /^home · Weekly 80%/);
  assert.match(run('--status'), /^Weekly 90%/);
  assert.equal(JSON.parse(readFileSync(file('work'))).snapshots[0].weekly.used_percent, 40);
  assert.equal(JSON.parse(run('--profile', 'home', '--history', '--format', 'json')).weekly.latest_used_percent, 20);
  run('--profile', 'work', '--forget-history');
  assert.equal(existsSync(file('work')), false);
  assert.equal(existsSync(file('home')), true);
  assert.equal(existsSync(join(directory, 'codexresets-history.json')), false);
});
