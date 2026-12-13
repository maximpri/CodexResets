import assert from 'node:assert/strict';
import test from 'node:test';
import { createAlerts, notifyDesktop, parseThresholds } from '../src/alerts.mjs';
import { parseArguments, watchReports } from '../src/cli.mjs';
import { SafeError } from '../src/errors.mjs';
import { normalizeReport } from '../src/report.mjs';

const start = Date.parse('2026-07-13T12:00:00Z');
const inMinutes = (minutes) => new Date(start + minutes * 60_000);

function report(weekly, fiveHour = 75, minutes = 0) {
  return {
    checkedAt: inMinutes(minutes),
    recommendation: { action: 'NO_SAVED_RESET', constrainingWindow: 'weekly' },
    fiveHourUsage: { remainingPercent: fiveHour, resetsAt: inMinutes(220) },
    weeklyUsage: { remainingPercent: weekly, resetsAt: inMinutes(4800) },
    credits: [],
  };
}

function alerts(options = {}, overrides = {}) {
  const messages = [];
  const errors = [];
  const check = createAlerts({ notify: true, desktopNotify: true, ...options }, {
    stdout: { isTTY: true },
    stderr: { write: (text) => errors.push(text) },
    notifyDesktop: async (text) => messages.push(text),
    ...overrides,
  });
  return { check, messages, errors };
}

test('parses thresholds as whole remaining percentages, with automatic zero', () => {
  assert.deepEqual(parseThresholds('5, 25,10, 25'), [25, 10, 5]);
  assert.deepEqual(parseThresholds('1,99'), [99, 1]);
  for (const value of ['', ' ', '100', '0', '1,,2', '5.5', '-5', '10%', '1e1']) {
    assert.throws(() => parseThresholds(value), SafeError);
  }
});

test('reports a quiet baseline, then only crossed bands and exhaustion', async () => {
  const { check, messages, errors } = alerts();
  const changes = [];
  for (const value of [40, 32, 25, 21, 10, 4, 3, 0, 0]) {
    changes.push(await check(report(value)));
  }
  assert.deepEqual(changes, [true, false, true, false, true, true, false, true, false]);
  assert.deepEqual(messages, [
    'Weekly 25% left.', 'Weekly 10% left.', 'Weekly 4% left.', 'Weekly limit reached.',
  ]);
  assert.deepEqual(errors, Array(4).fill('\u0007'));
});

test('combines simultaneous changes, honors custom thresholds and advances a silent baseline', async () => {
  const { check, messages, errors } = alerts({ thresholds: [30, 15] }, { stdout: { isTTY: false } });
  await check(report(35, 35));
  assert.equal(await check(report(30, 3)), true);
  assert.equal(await check(report(25, 2)), false);
  assert.equal(await check(report(97, 99), { silent: true }), true);
  assert.equal(await check(report(97, 98)), false);
  assert.deepEqual(messages, ['5-hour 3% left. Weekly 30% left.']);
  assert.deepEqual(errors, []);
});

test('tracks usage availability, shifted resets and changing forecast risk', async () => {
  const { check, messages } = alerts();
  const sample = report(50);
  await check(sample);
  sample.fiveHourUsage.resetsAt = inMinutes(221);
  assert.equal(await check(sample), false);
  sample.fiveHourUsage.resetsAt = inMinutes(510);
  assert.equal(await check(sample), true);
  sample.weeklyUsage.plan = { gapMs: 100_000 };
  assert.equal(await check(sample), true);
  sample.weeklyUsage.plan.gapMs = 0;
  assert.equal(await check(sample), true);
  sample.weeklyUsage = null;
  assert.equal(await check(sample), true);
  assert.equal(await check(sample), false);
  sample.weeklyUsage = report(50).weeklyUsage;
  assert.equal(await check(sample), true);
  assert.match(messages.join(' '), /reset time changed.*may run out.*improved.*unavailable.*restored/);
});

test('follows banked reset deadlines independently of usage and ignores expired rows and identifiers', async () => {
  const { check, messages } = alerts();
  const credit = { expiresAt: inMinutes(1500), id: 'secret', title: 'private' };
  const sample = report(60);
  sample.credits = [credit];
  sample.nextSavedReset = credit;
  await check(sample);
  sample.credits.push({ expiresAt: inMinutes(-5) });
  assert.equal(await check(sample), false);
  for (const minutes of [60, 1140, 1440, 1485]) {
    sample.checkedAt = inMinutes(minutes);
    assert.equal(await check(sample), true);
    assert.equal(await check(sample), false);
  }
  sample.checkedAt = inMinutes(1500);
  sample.nextSavedReset = null;
  assert.equal(await check(sample), true);
  sample.credits.push({ expiresAt: null });
  assert.equal(await check(sample), true);
  assert.deepEqual(messages, [
    'Banked reset expires within 24 hours.',
    'Banked reset expires within 6 hours.',
    'Banked reset expires within 1 hour.',
    'Banked reset expires within 15 minutes.',
    '0 banked resets available.',
    '1 banked reset available.',
  ]);
});

test('handles timing changes, coalesces recommendations and never forwards external text', async () => {
  const { check, messages } = alerts();
  const sample = report(70);
  await check(sample);
  sample.recommendation = { action: 'private', reason: 'not for display', recommendedAt: inMinutes(45) };
  assert.equal(await check(sample), true);
  sample.recommendation.recommendedAt = inMinutes(30);
  assert.equal(await check(sample), false);
  sample.recommendation.recommendedAt = sample.checkedAt;
  assert.equal(await check(sample), true);
  sample.subscription = { expiresAt: inMinutes(240) };
  assert.equal(await check(sample), true);
  assert.deepEqual(messages, [
    'Your usage plan changed. Check CodexResets.',
    'Check your reset options now.',
    'Subscription timing changed.',
  ]);
});

test('desktop failures warn once, leave no private diagnostics and preserve subsequent updates', async () => {
  const { check, messages, errors } = alerts({ notify: false }, {
    notifyDesktop: async () => { throw new Error('private'); },
  });
  await check(report(38));
  assert.equal(await check(report(20)), true);
  assert.equal(await check(report(19)), false);
  assert.equal(await check(report(10)), true);
  assert.deepEqual(messages, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Watching continues/);
  assert.doesNotMatch(errors[0], /private/);
});

test('notification transports pass text in a separate argument and use no shell', async () => {
  const message = 'Weekly 5% left.';
  for (const platform of ['darwin', 'linux']) {
    await notifyDesktop(message, {
      platform,
      run: (file, args, options, callback) => {
        assert.equal(file, platform === 'darwin' ? '/usr/bin/osascript' : 'notify-send');
        assert.equal(args.at(-1), message);
        assert.ok(!args.slice(0, -1).join(' ').includes(message));
        assert.equal(options.shell, false);
        assert.ok(options.timeout > 0);
        callback(null);
      },
    });
    await assert.rejects(notifyDesktop(message, {
      platform,
      run: (file, args, options, callback) => callback(new Error('private')),
    }), SafeError);
  }
  await assert.rejects(notifyDesktop(message, { platform: 'unsupported' }), SafeError);
});

test('watch mode renders threshold crossings even when the recommendation stays unchanged', async () => {
  for (const mode of ['--notify', '--bell-only']) {
    const options = parseArguments(['--watch', '15m', mode, '--thresholds', '35']);
    const printed = [];
    const messages = [];
    const output = [];
    const samples = [40, 34, 26, 10, 0, 0];
    await watchReports(options, {
      maximumIterations: samples.length,
      buildReport: async () => normalizeReport({
        credits: [],
        usage: { rate_limit: { secondary_window: {
          used_percent: 100 - samples.shift(),
          window_minutes: 10080,
          reset_at: inMinutes(8640),
        } } },
      }, { now: inMinutes(0), timeZone: 'UTC' }),
      renderReport: (sample) => {
        assert.equal(sample.recommendation.action, 'NO_SAVED_RESET');
        printed.push(sample.weeklyUsage.remainingPercent);
        return '';
      },
      wait: async () => {},
      notifyDesktop: async (text) => messages.push(text),
      stdout: { isTTY: true, write: () => {} },
      stderr: { write: (text) => output.push(text) },
    });
    assert.deepEqual(printed, [40, 34, 0]);
    assert.deepEqual(output, ['\u0007', '\u0007']);
    assert.deepEqual(messages, mode === '--notify' ? ['Weekly 34% left.', 'Weekly limit reached.'] : []);
  }
});
