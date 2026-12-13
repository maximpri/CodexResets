import { summarizeHistory } from './history.mjs';
import { backtest, historyProfile, usageProfileJson } from './pace.mjs';

const WINDOWS = [['weekly', 'Weekly'], ['five_hour', 'Five-hour']];

// Each glyph is one observation, independent of the interval between checks.
// Work backwards to keep the newest observation when a terminal is narrow.
function sparkline(samples, name, width, scale, divider) {
  let line = '';
  let first = samples.length;
  for (let i = samples.length - 1; i >= 0; i--) {
    const current = samples[i][name];
    const next = samples[i + 1]?.[name];
    const changed = next && (next.used_percent < current.used_percent
      || Math.abs(Date.parse(next.resets_at) - Date.parse(current.resets_at)) > 60_000);
    const glyph = scale[Math.round(current.used_percent * (scale.length - 1) / 100)];
    const cell = changed ? glyph + divider : glyph;
    if (cell.length + line.length > width) break;
    line = cell + line;
    first = i;
  }
  return { line, first };
}

function historyTable(summary, snapshots, { timeZone, width = 96, ascii }) {
  const lines = [
    'Sanitized usage history',
    `Snapshots: ${summary.snapshot_count}`,
    `Five-hour samples: ${summary.five_hour?.sample_count ?? 0}`,
    `Weekly samples: ${summary.weekly?.sample_count ?? 0}`,
    `Oldest: ${summary.first_checked_at ?? 'none'}`,
    `Latest: ${summary.last_checked_at ?? 'none'}`,
    '',
  ];
  if (!summary.weekly && !summary.five_hour) {
    lines.push('Add --record to save usage samples.');
    return lines;
  }

  const scale = ascii ? '.:-=+*#@' : '▁▂▃▄▅▆▇█';
  const divider = ascii ? '|' : '│';
  const date = new Intl.DateTimeFormat('en-US', {
    timeZone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const stamp = (row) => date.format(new Date(row.checked_at));
  lines.push(
    'Latest samples, oldest to newest',
    `${scale[0]} 0%   ${scale.at(-1)} 100%   ${divider} reset or correction`,
    `Zone  ${date.resolvedOptions().timeZone}`,
  );

  for (const [name, label] of WINDOWS) {
    const window = summary[name];
    if (!window) continue;
    const samples = snapshots.filter((row) => row[name]);
    const { line, first } = sparkline(samples, name, width, scale, divider);
    const count = samples.length - first;
    lines.push(
      '',
      `${label}   ${Number(window.latest_used_percent.toFixed(2))}% used at last sample`,
      count > 1 ? `${stamp(samples[first])} to ${stamp(samples.at(-1))}` : stamp(samples[first]),
      line,
    );

    const profile = window.usage_profile;
    if (!profile.observed_intervals) {
      lines.push('Record checks 15 min to 2 hours apart.');
      continue;
    }
    const stats = [
      ['Recent (up to 2h)', profile.recent_points_per_hour],
      ['Average', profile.historical_points_per_hour],
      ['Busy (90th pct.)', profile.busy_points_per_hour],
    ];
    const pace = (value) => value === null ? 'learning' : `${value} pts/hour`;
    const row = stats.map(([kind, value]) => `${kind} ${pace(value)}`).join('   ');
    if (row.length <= width) lines.push(row);
    else lines.push(...stats.map(([kind, value]) => kind.padEnd(20) + pace(value)));
    if (profile.personalized) lines.push(`Personalized from ${profile.observed_days} days of data`);
    const { forecasts, mean_absolute_error_points: error } = window.backtest;
    if (forecasts) {
      lines.push(
        `${forecasts} next-sample forecast${forecasts === 1 ? '' : 's'} tested`,
        `Mean absolute error   ${error} points`,
      );
    } else {
      lines.push('No forecasts to test yet.');
    }
  }
  return lines;
}

export function renderHistory(history, options = {}) {
  const summary = summarizeHistory(history);
  const snapshots = [...history.snapshots].sort((a, b) => Date.parse(a.checked_at) - Date.parse(b.checked_at));
  for (const [name] of WINDOWS) {
    if (!summary[name]) continue;
    summary[name].usage_profile = usageProfileJson(historyProfile(snapshots, name, options.timeZone));
    summary[name].backtest = backtest(snapshots, name, options.timeZone);
  }
  const content = options.format === 'json'
    ? JSON.stringify(summary, null, 2)
    : historyTable(summary, snapshots, options).join('\n');
  return `${content}\n`;
}
