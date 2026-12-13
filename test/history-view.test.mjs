import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyHistory } from '../src/history.mjs';
import { renderHistory } from '../src/history-view.mjs';

const epoch = Date.parse('2026-07-14T00:00:00Z');
const at = (minutes) => new Date(epoch + minutes * 60_000).toISOString();

function historyFrom(values) {
  return {
    schema_version: 1,
    snapshots: values.map((used, index) => ({
      checked_at: at(index * 30),
      weekly: { used_percent: used, resets_at: at(6 * 24 * 60) },
      five_hour: {
        used_percent: (index % 10) * 11,
        resets_at: at(300 * (Math.floor(index / 10) + 1)),
      },
    })),
  };
}

test('empty histories keep the summary and explain how to collect data', () => {
  const output = renderHistory(emptyHistory());
  assert.match(output, /^Sanitized usage history\nSnapshots: 0/);
  assert.match(output, /--record/);
  assert.doesNotMatch(output, /pts\/hour|forecasts tested/);
  const summary = JSON.parse(renderHistory(emptyHistory(), { format: 'json' }));
  assert.equal(summary.weekly, null);
  assert.equal(summary.five_hour, null);
});

test('usage charts mark changes of reset window and falling usage in time order', () => {
  const history = historyFrom([0, 100, 0, 50, 100]);
  history.snapshots[4].weekly.resets_at = at(7 * 24 * 60);
  history.snapshots[1].weekly.resets_at = at(6 * 24 * 60 + 1);
  history.snapshots.reverse();
  const output = renderHistory(history, { timeZone: 'UTC' });
  assert.match(output, /▁█│▁▅│█/);
  assert.match(output, /Jul 14, 00:00 to Jul 14, 02:00/);
  assert.match(output, /Weekly +100% used at last sample/);
  assert.equal(history.snapshots[0].checked_at, at(120));
  const ascii = renderHistory(history, { timeZone: 'America/Toronto', ascii: true });
  assert.match(ascii, /\.@\|\.\+\|@/);
  assert.match(ascii, /Jul 13, 20:00 to Jul 13, 22:00/);
});

test('charts keep the newest sample, respect width, and support plain ASCII', () => {
  const history = historyFrom(Array.from({ length: 141 }, (_, i) => i % 7));
  history.snapshots.at(-1).weekly.used_percent = 100;
  for (const width of [40, 68, 80, 96]) {
    for (const ascii of [true, false]) {
      const output = renderHistory(history, { width, ascii, timeZone: 'America/Argentina/Buenos_Aires' });
      assert.ok(output.endsWith('\n'));
      assert.match(output, ascii ? /^\..*\|.*@$/m : /^▁.*│.*█$/m);
      if (ascii) assert.doesNotMatch(output, /[^\x00-\x7F]/);
      for (const line of output.split('\n')) assert.ok(line.length <= width, line);
    }
  }
});

test('history reports recent, historical and busy rates and independently replayed errors', () => {
  const history = historyFrom([1, 2, 3, 4, 5, 6, 7, 9, 11, 13, 15]);
  const output = renderHistory(history, { timeZone: 'UTC' });
  assert.match(output, /Recent .*4 pts\/hour/);
  assert.match(output, /Average +2\.8 pts\/hour/);
  assert.match(output, /Busy .*4 pts\/hour/);
  assert.match(output, /10 next-sample forecasts tested/);
  assert.match(output, /Mean absolute error/);
  const summary = JSON.parse(renderHistory(history, { timeZone: 'UTC', format: 'json' }));
  assert.equal(summary.weekly.usage_profile.recent_points_per_hour, 4);
  assert.equal(summary.weekly.usage_profile.historical_points_per_hour, 2.8);
  assert.equal(summary.weekly.usage_profile.busy_points_per_hour, 4);
  assert.equal(summary.five_hour.usage_profile.recent_points_per_hour, null);
  assert.equal(summary.weekly.backtest.forecasts, 10);
  assert.ok(summary.weekly.backtest.mean_absolute_error_points > 0);
  assert.equal(summary.five_hour.backtest.mean_absolute_error_points, 0);
});

test('missing windows and sparse samples do not invent pace or copy private fields', () => {
  const history = historyFrom([0, 50]);
  delete history.snapshots[0].five_hour;
  delete history.snapshots[1].five_hour;
  history.snapshots[1].checked_at = at(180);
  history.snapshots[1].weekly.secret = 'must-not-leak';
  const text = renderHistory(history);
  assert.match(text, /Record checks 15 min to 2 hours apart/);
  assert.doesNotMatch(text, /must-not-leak|NaN|pts\/hour/);
  const json = renderHistory(history, { format: 'json' });
  assert.doesNotMatch(json, /must-not-leak|secret|snapshots/);
  assert.deepEqual(JSON.parse(json).weekly.backtest, {
    forecasts: 0, mean_absolute_error_points: null,
  });
});
