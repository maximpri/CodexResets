import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeReport, renderJson, renderStatus, renderTable } from '../src/report.mjs';
import { isRedemptionDue } from '../src/redemption.mjs';
import { backtest, estimatePace, weightedDurationMs } from '../src/pace.mjs';

const now = new Date('2026-07-13T12:00:00Z');
const at = (minutes) => new Date(+now + minutes * 60_000).toISOString();
const options = { now, timeZone: 'UTC' };

function report({ five = 20, weekly = 20, minutes = 90, days = 3, banked = true,
  expiry = 14 * 1440, subscription, history, reached = false } = {}) {
  return normalizeReport({
    credits: banked ? [{ id: 'synthetic-private', status: 'available', expires_at: at(expiry) }] : [],
    subscription,
    usage: { rate_limit: {
      limit_reached: reached,
      primary_window: { window_minutes: 300, used_percent: five, reset_at: at(minutes) },
      secondary_window: { window_minutes: 10080, used_percent: weekly, reset_at: at(days * 1440) },
    } },
  }, { ...options, history });
}

test('keeps the banked reset at 95% when the five-hour limit resets in five minutes', () => {
  const data = report({ five: 95, minutes: 5 });
  assert.equal(data.fiveHourUsage.plan.gapMs, 0);
  assert.equal(data.recommendation.action, 'WAIT_FOR_FIVE_HOUR_RESET');
  assert.equal(isRedemptionDue(data), false);
  assert.match(renderTable(data), /Keep the banked reset.*resets in 5m/);
  assert.doesNotMatch(renderTable(data), /READY NOW/);
});

test('offers a reset only for meaningful interruptions, including at the 15 minute boundary', () => {
  assert.equal(isRedemptionDue(report({ five: 100, minutes: 14, reached: true })), false);
  assert.equal(isRedemptionDue(report({ five: 100, minutes: 15, reached: true })), true);
  const both = report({ five: 100, minutes: 5, weekly: 97, reached: true });
  assert.equal(both.recommendation.constrainingWindow, 'weekly');
  assert.equal(isRedemptionDue(both), true);
  const expiring = report({ five: 95, minutes: 5, expiry: 10 });
  assert.equal(isRedemptionDue(expiring), false);
});

test('distinguishes actual exhaustion from future risk in every view', () => {
  const data = report({ five: 100, minutes: 65, banked: false, reached: true });
  for (const config of [{ width: 40 }, { width: 68 }, { details: true }]) {
    const view = renderTable(data, config);
    assert.match(view, /LIMIT REACHED/);
    assert.match(view, /1h 5m/);
    assert.doesNotMatch(view, /may run out|slow your usage|0m, before reset/i);
  }
  assert.equal(data.weeklyUsage.limitReached, false);
  assert.match(renderStatus(data), /5h LIMIT REACHED/);
  assert.match(renderStatus(report({ weekly: 100 })), /Weekly resets in 3d/);
  assert.match(renderStatus(report({ weekly: 100, five: 100 })), /Weekly resets in 3d/);
  const json = JSON.parse(renderJson(data));
  assert.equal(json.five_hour_usage.plan.estimated_runway_seconds, 0);
  assert.equal(json.five_hour_usage.plan.estimated_downtime_seconds, 3900);
  assert.equal(json.weekly_usage.limit_reached, false);
  assert.equal(json.five_hour_usage.limit_reached, true);
});

test('unknown limits never imply sufficient capacity', () => {
  const data = report({ weekly: null, five: null, banked: false });
  assert.equal(data.recommendation.action, 'CHECK_USAGE');
  assert.match(renderStatus(data), /Usage unavailable/);
  assert.doesNotMatch(renderTable(data), /Continue using/);
});

test('budgets and forecast demand share the horizon, respecting expiry but ignoring renewal', () => {
  const plain = report({ weekly: 70, days: 3 });
  const weekly = plain.weeklyUsage.plan;
  assert.equal(weekly.budget, 10);
  assert.equal(weekly.unit, 'day');
  assert.equal(weekly.pace, 17.5);
  assert.equal(weekly.reductionPercent, 43);
  assert.ok(weekly.runwayMs > 0 && weekly.runwayMs < 3 * 86400_000);
  assert.equal(weekly.runwayMs + weekly.gapMs, 3 * 86400_000);
  const subscription = { active_until: at(1440), will_renew: false };
  const shorter = report({ weekly: 70, days: 3, subscription });
  assert.equal(shorter.weeklyUsage.plan.budget, 30);
  assert.equal(shorter.weeklyUsage.plan.reductionPercent, 0);
  assert.equal(shorter.weeklyUsage.plan.runwayMs, null);
  const renewing = report({ weekly: 70, days: 3, subscription: { ...subscription, will_renew: true } });
  assert.deepEqual(renewing.weeklyUsage.plan, weekly);
  assert.equal(plain.fiveHourUsage.plan.unit, 'hour');
  assert.ok(Math.abs(plain.fiveHourUsage.plan.budget - 80 / 1.5) < 0.01);
  assert.match(renderTable(plain), /Weekly budget 10 points\/day, forecast 17.5 points\/day/);
  assert.match(renderTable(plain), /Reduce pace by about 43%/);
});

test('default dashboard keeps both reset times visible, fits narrow widths and hides diagnostics', () => {
  const data = report({ five: 80, weekly: 85 });
  for (const width of [40, 67, 68, 80, 96, 120]) {
    for (const ascii of [true, false]) {
      const view = renderTable(data, { width, ascii, color: true })
        .replace(/\u001b\[[0-9;]*m/g, '');
      assert.match(view, /Weekly/);
      assert.match(view, /5-hour/);
      assert.doesNotMatch(view, /synthetic-private|KEY MILESTONES|NaN/);
      if (ascii) assert.doesNotMatch(view, /[━─╭╯•]/);
      for (const line of view.trimEnd().split('\n')) {
        assert.ok([...line].length <= width, line);
      }
    }
  }
  assert.match(renderTable(data), /5-hour runway.*\n[\s\S]*Weekly runway/);
  assert.match(renderTable(data, { details: true }), /KEY MILESTONES/);
});

test('learns hour and weekday patterns only with sufficient local evidence', () => {
  const history = [];
  for (let day = -3; day <= -1; day++) {
    for (let i = 0; i <= 4; i++) {
      history.push({
        checked_at: at(1440 * day + i * 30),
        weekly: { resets_at: at(1440 * day + 240), used_percent: i < 2 ? i * 4 : 8 },
      });
    }
  }
  const data = report({ history, weekly: 65 });
  const json = JSON.parse(renderJson(data)).weekly_usage;
  assert.equal(json.usage_profile.personalized, true);
  assert.equal(json.usage_profile.observed_intervals, 12);
  assert.equal(json.usage_profile.busy_points_per_hour, 8);
  assert.equal(json.usage_profile.historical_points_per_hour, 4);
  assert.equal(json.pace_source, 'window_average');
  assert.equal(report({ history: history.slice(1) }).weeklyUsage.usageProfile.learned, false);
  const schedule = data.weeklyUsage.schedule;
  const hour = (minutes) => weightedDurationMs(new Date(at(minutes)), new Date(at(minutes + 60)), schedule);
  assert.ok(hour(0) > hour(60));
  assert.notEqual(data.weeklyUsage.plan.pace, report({ weekly: 65 }).weeklyUsage.plan.pace);
  assert.ok(backtest(history, 'weekly', 'UTC').forecasts <= 12);
});

test('blends recent acceleration without using future samples or crossing a reset', () => {
  const samples = [0, 1, 2, 3, 10, 99].map((used, i) => ({
    checked_at: at((i - 4) * 60),
    weekly: { used_percent: used, resets_at: at(1440) },
  }));
  const estimate = (history) => estimatePace(history, 'weekly', now,
    new Date(at(1440)), 10, 7 * 86400_000, 'UTC');
  const result = estimate(samples);
  assert.equal(result.profile.recentHourly, 4);
  assert.equal(result.historySampleCount, 5);
  assert.ok(result.averagePercentPerDay > estimate(samples.slice(0, 1)).averagePercentPerDay);
  assert.equal(result.averagePercentPerDay, estimate(samples.slice(0, 4)).averagePercentPerDay);
  samples[3].weekly.used_percent = 80;
  assert.equal(estimate(samples).paceSource, 'window_average');
});

test('expiry checks ignore a window that will have reset and name the relevant interruption', () => {
  const future = report({ five: 95, minutes: 5, expiry: 20 });
  assert.equal(future.recommendation.estimatedResetValues.fiveHourPercent, null);
  const soon = report({ five: 95, minutes: 5, weekly: 85, expiry: 10 });
  assert.equal(soon.recommendation.action, 'USE_BEFORE_EXPIRY');
  assert.equal(soon.recommendation.constrainingWindow, 'weekly');
  assert.equal(soon.recommendation.estimatedResetValuePercent, 85);
  assert.equal(report({ five: 20, minutes: 250 }).fiveHourUsage.plan.reductionPercent, 20);
});

test('unattributed service blocks prompt a usage check without guessing a window', () => {
  const data = report({ reached: true, five: 98 });
  assert.equal(data.recommendation.action, 'CHECK_USAGE');
  assert.equal(isRedemptionDue(data), false);
  assert.match(renderTable(data), /affected window/);
  assert.match(renderStatus(data), /Check \/usage/);
  assert.equal(JSON.parse(renderJson(data)).unidentified_limit, true);
});
