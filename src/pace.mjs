// History stays in the existing allowlisted schema. All model parameters and
// backtests are reconstructed in memory, separately for each limit window.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const baseline = (hour) => hour >= 8 && hour < 22 ? 1.25 : 0.65;

function observations(snapshots, name, before) {
  return snapshots.flatMap((snapshot) => {
    const window = snapshot?.[name];
    const at = new Date(snapshot?.checked_at);
    const reset = new Date(window?.resets_at);
    const used = window?.used_percent;
    return at < before && reset > at && Number.isFinite(used) && used >= 0 && used <= 100
      ? [{ at, reset, used }] : [];
  }).sort((a, b) => a.at - b.at);
}

function comparable(left, right) {
  return right.at > left.at && right.used >= left.used
    && Math.abs(right.reset - left.reset) <= MINUTE;
}

function intervals(points) {
  const rows = [];
  for (let i = 1; i < points.length; i++) {
    const left = points[i - 1];
    const right = points[i];
    const hours = (right.at - left.at) / HOUR;
    if (comparable(left, right) && hours >= 0.25 && hours <= 2) {
      rows.push({ left, right, hours, delta: right.used - left.used, index: i });
    }
  }
  return rows;
}

function localClock(timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'short',
  });
  // A single backtest visits the same historical intervals repeatedly.
  const memo = new Map();
  return (at) => {
    if (memo.has(at)) return memo.get(at);
    const parts = Object.fromEntries(formatter.formatToParts(at).map((p) => [p.type, p.value]));
    const result = {
      hour: Number(parts.hour), minute: Number(parts.minute), weekday: parts.weekday,
      date: [parts.year, parts.month, parts.day].join('-'),
    };
    memo.set(at, result);
    return result;
  };
}

function scheduleFor(points, clock) {
  const rows = intervals(points);
  const hours = new Map();
  const weekdays = new Map();
  const dates = new Set();
  let total = 0;
  let exposure = 0;
  for (const { left, right, hours: duration, delta } of rows) {
    const local = clock((+left.at + +right.at) / 2);
    dates.add(local.date);
    total += delta;
    exposure += duration * baseline(local.hour);
    for (const [map, key] of [[hours, local.hour], [weekdays, local.weekday]]) {
      const bucket = map.get(key) ?? { delta: 0, exposure: 0 };
      bucket.delta += delta;
      bucket.exposure += duration * baseline(local.hour);
      map.set(key, bucket);
    }
  }
  const learned = rows.length >= 12 && dates.size >= 3 && total > 0;
  // Shrink sparse buckets toward the day/night prior. Unseen times retain it.
  const factor = (bucket) => {
    if (!learned || !bucket) return 1;
    return (bucket.delta * exposure / total + 3) / (bucket.exposure + 3);
  };
  const rates = rows.map(({ delta, hours }) => delta / hours).sort((a, b) => a - b);
  return {
    profile: {
      learned, intervals: rows.length, days: dates.size,
      meanHourly: rows.length ? total / rows.reduce((sum, r) => sum + r.hours, 0) : null,
      busyHourly: rates.length >= 10 ? rates[Math.ceil(rates.length * 0.9) - 1] : null,
    },
    segment(at) {
      const local = clock(at);
      const multiplier = factor(hours.get(local.hour)) * factor(weekdays.get(local.weekday));
      const weight = baseline(local.hour) * clamp(multiplier, 0.5, 2);
      const duration = (60 - local.minute) * MINUTE - (at % MINUTE + MINUTE) % MINUTE;
      return { weight, duration };
    },
  };
}

export function weightedDurationMs(start, end, schedule) {
  let sum = 0;
  for (let cursor = +start; cursor < +end;) {
    const { duration, weight } = schedule.segment(cursor);
    const step = Math.min(duration, end - cursor);
    sum += step * weight;
    cursor += step;
  }
  return sum;
}

export function dateAfterWeightedDuration(start, weightedMs, end, schedule) {
  if (weightedMs <= 0) return new Date(start);
  for (let cursor = +start; cursor < +end;) {
    const { duration, weight } = schedule.segment(cursor);
    const step = Math.min(duration, end - cursor);
    if (weightedMs <= step * weight) return new Date(cursor + weightedMs / weight);
    weightedMs -= step * weight;
    cursor += step;
  }
  return null;
}

function estimate(previous, current, duration, clock) {
  const schedule = scheduleFor(previous, clock);
  const start = new Date(current.reset - duration);
  const elapsed = current.at - start;
  let first = current;
  let sampleCount = 1;
  for (let i = previous.length - 1; i >= 0; i--) {
    const point = previous[i];
    if (point.at < start || Math.abs(current.reset - point.reset) > MINUTE
      || !comparable(point, first)) break;
    first = point;
    sampleCount++;
  }
  const observedMs = current.at - first.at;
  const delta = current.used - first.used;
  const recorded = observedMs >= 15 * MINUTE && (delta > 0 || observedMs >= duration / 2);
  const recent = previous.find((point) => point.at >= first.at && point.at >= current.at - 2 * HOUR);
  const recentSpan = recent ? current.at - recent.at : 0;
  const recentHourly = recentSpan >= 15 * MINUTE
    ? (current.used - recent.used) * HOUR / recentSpan : null;
  let rate = null;
  if (recorded) {
    rate = delta * DAY / weightedDurationMs(first.at, current.at, schedule);
    if (recentHourly !== null && recent.at > first.at && sampleCount >= 4) {
      const recentRate = (current.used - recent.used) * DAY
        / weightedDurationMs(recent.at, current.at, schedule);
      rate = 0.75 * rate + 0.25 * Math.min(recentRate, rate * 3);
    }
  } else if (elapsed >= 15 * MINUTE && elapsed <= duration && current.used > 0) {
    rate = current.used * DAY / weightedDurationMs(start, current.at, schedule);
  }
  return {
    schedule, averagePercentPerDay: rate,
    paceSource: recorded ? 'recorded_history' : rate === null ? 'insufficient_data' : 'window_average',
    historySampleCount: recorded ? sampleCount : 0,
    historyObservedMs: recorded ? observedMs : 0,
    profile: { ...schedule.profile, recentHourly },
  };
}

export function estimatePace(snapshots, name, at, reset, used, duration, timeZone) {
  return estimate(observations(snapshots, name, at), { at, reset, used }, duration, localClock(timeZone));
}

// Replay recent one-step forecasts with only the information available at
// the time of each prediction. Never measure across a reset or a usage drop.
export function backtest(snapshots, name, timeZone) {
  const points = observations(snapshots, name, Infinity);
  const clock = localClock(timeZone);
  const duration = name === 'weekly' ? 7 * DAY : 5 * HOUR;
  const errors = [];
  for (const { left, right, index } of intervals(points).slice(-24)) {
    const { averagePercentPerDay: rate, schedule } = estimate(points.slice(0, index - 1), left, duration, clock);
    if (rate === null) continue;
    const predicted = Math.min(100, left.used + rate * weightedDurationMs(left.at, right.at, schedule) / DAY);
    errors.push(Math.abs(predicted - right.used));
  }
  return {
    forecasts: errors.length,
    mean_absolute_error_points: errors.length
      ? Number((errors.reduce((sum, error) => sum + error, 0) / errors.length).toFixed(2)) : null,
  };
}

export function historyProfile(snapshots, name, timeZone) {
  const points = observations(snapshots, name, Infinity);
  const last = points.at(-1);
  if (!last) return { intervals: 0, days: 0, learned: false, recentHourly: null, meanHourly: null, busyHourly: null };
  const duration = name === 'weekly' ? 7 * DAY : 5 * HOUR;
  const clock = localClock(timeZone);
  const { profile } = estimate(points.slice(0, -1), last, duration, clock);
  return { ...scheduleFor(points, clock).profile, recentHourly: profile.recentHourly };
}

export function usageProfileJson(profile) {
  const rounded = (value) => Number.isFinite(value) ? Number(value.toFixed(2)) : null;
  return {
    personalized: profile.learned,
    observed_intervals: profile.intervals,
    observed_days: profile.days,
    recent_points_per_hour: rounded(profile.recentHourly),
    historical_points_per_hour: rounded(profile.meanHourly),
    busy_points_per_hour: rounded(profile.busyHourly),
  };
}
