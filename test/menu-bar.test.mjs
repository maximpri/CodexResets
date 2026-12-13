import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { menuSnapshot, runMenuBar } from '../src/menu-bar.mjs';
import { normalizeReport } from '../src/report.mjs';

const fixture = JSON.parse(await readFile(new URL('fixtures/credits.json', import.meta.url), 'utf8'));
const settings = { now: new Date('2026-07-13T23:25:36Z'), timeZone: 'UTC' };

test('menu sends only display data and shows the planning budget and imminent expiry', () => {
  const data = structuredClone(fixture);
  data.credits.push({ id: 'private', status: 'available', expires_at: '2026-01-01' });
  data.credits[0].title = 'private';
  const report = normalizeReport(data, settings);
  const menu = menuSnapshot(report, { input: 'private.json', profile: 'work' });
  const serialized = JSON.stringify(menu);
  assert.equal(menu.status, '5h 80%  W 80%');
  assert.match(serialized, /work .*Offline preview/);
  assert.match(serialized, /Every 15m/);
  assert.match(serialized, /Resets Jul 20/);
  assert.match(serialized, /Budget .*points\/day/);
  assert.match(serialized, /Reduce pace by/);
  assert.match(serialized, /3 available/);
  assert.match(serialized, /Next expires Jul 17/);
  assert.doesNotMatch(serialized, /example000|private|RateLimitResetCredit|used_percent/);
});

test('menu distinguishes exhausted, unknown and missing data', () => {
  const data = structuredClone(fixture);
  data.usage.rate_limit.primary_window.used_percent = 100;
  delete data.usage.rate_limit.secondary_window;
  data.credits = [{ status: 'available' }];
  const menu = menuSnapshot(normalizeReport(data, settings));
  assert.equal(menu.status, '5h 0%');
  assert.match(menu.sections[1].title, /Limit reached/);
  assert.match(JSON.stringify(menu), /Expiry unknown/);
  assert.doesNotMatch(JSON.stringify(menu), /Weekly|Reduce pace/);
  const missing = menuSnapshot(normalizeReport({ credits: [] }, settings));
  assert.equal(missing.status, 'Codex —');
  assert.match(JSON.stringify(missing), /CHECK USAGE/);
});

test('menu rejects unsupported platforms before reading account data', async () => {
  await assert.rejects(runMenuBar({}, { platform: 'linux' }), /requires macOS/);
});

test('menu errors are private, refreshes are serial and closing the companion ends polling', async () => {
  const report = normalizeReport(fixture, settings);
  let reads = 0;
  let delivered = 0;
  const before = process.listenerCount('SIGINT');
  await runMenuBar({ watchMs: 150, input: 'private' }, {
    platform: 'darwin',
    spawnImpl: (binary, args, options) => {
      assert.equal(binary, '/usr/bin/swift');
      assert.match(args[0], /MenuBar\.swift$/);
      assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'PATH', 'TMPDIR']);
      // Exercise the real pipe protocol on macOS and Linux without opening a UI.
      return spawn(process.execPath, ['--input-type=module', '-e', `
        import { createInterface } from 'node:readline';
        import assert from 'node:assert/strict';
        let received = 0;
        createInterface({ input: process.stdin }).on('line', (line) => {
          assert.doesNotMatch(line, /private/);
          const snapshot = JSON.parse(line);
          if (++received === 1) {
            assert.equal(snapshot.status, 'Codex !');
            process.stdout.write('refresh\\n');
          } else {
            assert.equal(snapshot.status, '5h 80%  W 80%');
            if (received === 3) process.exit(0);
          }
        });
        process.stdout.write('unrecognized\\nrefresh\\nrefresh\\n');
      `], { timeout: 5_000 });
    },
    buildReport: async () => {
      reads++;
      if (reads === 1) throw new Error('private');
      return report;
    },
    onReport: async (value) => {
      assert.equal(value, report);
      delivered++;
    },
  });
  assert.equal(reads, 3);
  assert.equal(delivered, 2);
  assert.equal(process.listenerCount('SIGINT'), before);
});
