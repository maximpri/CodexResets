import { usageProfileJson, estimatePace, weightedDurationMs, dateAfterWeightedDuration } from './pace.mjs';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FIVE_HOURS = 5 * HOUR;
const WEEK = 7 * DAY;
const RESET_TARGET_PERCENT = 95;
const EXPIRY_BUFFER = 15 * MINUTE;
const METHODOLOGY_VERSION = 4;
const MIN_USEFUL_GAP = 15 * MINUTE;

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  green: '\u001b[32m',
};

const stripAnsi = (value) => String(value).replace(/\u001b\[[0-9;]*m/g, '');
const visibleLength = (value) => [...stripAnsi(value)].length;
const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));
const rounded = (value) => Number.isFinite(value) ? Number(value.toFixed(2)) : null;

function finiteNumber(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(number) ? number : null;
}

function timestampDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? new Date(value) : null;
  if ((typeof value !== 'number' && typeof value !== 'string')
    || (typeof value === 'string' && !value.trim())) return null;
  const numeric = finiteNumber(value);
  const date = numeric === null
    ? new Date(value ?? '')
    : new Date(Math.abs(numeric) < 1_000_000_000_000 ? numeric * 1000 : numeric);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function validateTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format();
    return timeZone;
  } catch {
    throw new Error(`Unknown time zone: ${timeZone}`);
  }
}

function dateParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
    timeZoneName: 'short',
  });
  return Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
}

function formatDate(date, timeZone, { seconds = true, weekday = true } = {}) {
  const part = dateParts(date, timeZone);
  const prefix = weekday ? `${part.weekday} ` : '';
  const clock = seconds
    ? `${part.hour}:${part.minute}:${part.second}`
    : `${part.hour}:${part.minute}`;
  return `${prefix}${part.year}-${part.month}-${part.day} ${clock} ${part.timeZoneName}`;
}

export function formatDuration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return 'unknown';
  if (milliseconds <= 0) return 'expired';
  if (milliseconds < MINUTE) return '<1m';

  const totalMinutes = Math.floor(milliseconds / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours || days) parts.push(`${hours}h`);
  parts.push(`${minutes}m`);
  return parts.join(' ');
}

export function urgencyFor(milliseconds) {
  if (!Number.isFinite(milliseconds)) return 'UNKNOWN';
  if (milliseconds <= 0) return 'EXPIRED';
  if (milliseconds <= HOUR) return 'NOW';
  if (milliseconds <= 6 * HOUR) return 'SOON';
  if (milliseconds <= 24 * HOUR) return 'TODAY';
  return 'LATER';
}

function windowDurationMs(window) {
  const seconds = finiteNumber(window?.limit_window_seconds);
  if (seconds !== null && seconds > 0) return seconds * 1000;
  const minutes = finiteNumber(window?.window_minutes);
  if (minutes !== null && minutes > 0) return minutes * MINUTE;
  return null;
}

function normalizeUsageWindow(data, checkedAt, timeZone, definition, snapshots) {
  const usage = data?.usage ?? data;
  const rateLimit = usage?.rate_limit ?? usage?.rateLimit;
  if (!rateLimit || typeof rateLimit !== 'object') return null;

  const candidates = [
    ['primary', rateLimit.primary_window ?? rateLimit.primary],
    ['secondary', rateLimit.secondary_window ?? rateLimit.secondary],
  ]
    .map(([kind, window]) => ({ kind, window, durationMs: windowDurationMs(window) }))
    .filter(({ window, durationMs }) => window && durationMs !== null)
    .filter(({ durationMs }) => (
      durationMs >= definition.minimumMs && durationMs <= definition.maximumMs
    ))
    .sort((a, b) => (
      Math.abs(a.durationMs - definition.targetMs)
      - Math.abs(b.durationMs - definition.targetMs)
    ));

  const candidate = candidates[0];
  if (!candidate) return null;

  const used = finiteNumber(candidate.window.used_percent);
  if (used === null) return null;
  const usedPercent = clamp(used, 0, 100);
  const remainingPercent = 100 - usedPercent;
  const resetAfterSeconds = finiteNumber(candidate.window.reset_after_seconds);
  let resetsAt = timestampDate(candidate.window.reset_at ?? candidate.window.resets_at);
  if ((!resetsAt || resetsAt.getTime() <= checkedAt.getTime())
    && resetAfterSeconds !== null && resetAfterSeconds > 0) {
    resetsAt = new Date(checkedAt.getTime() + resetAfterSeconds * 1000);
  }
  if (!resetsAt || !(resetsAt > checkedAt)) return null;

  const startedAt = new Date(resetsAt.getTime() - candidate.durationMs);
  const elapsedMs = checkedAt.getTime() - startedAt.getTime();
  const {
    schedule, averagePercentPerDay, paceSource, historySampleCount, historyObservedMs, profile,
  } = estimatePace(snapshots, definition.name, checkedAt, resetsAt, usedPercent,
    candidate.durationMs, timeZone);
  const estimatedExhaustionAt = usedPercent >= 100
    ? new Date(checkedAt)
    : averagePercentPerDay === null || averagePercentPerDay <= 0
      ? null
      : dateAfterWeightedDuration(
        checkedAt,
        remainingPercent / averagePercentPerDay * DAY,
        resetsAt,
        schedule,
      );
  const projectedUsedAtReset = averagePercentPerDay === null
    ? usedPercent
    : clamp(usedPercent + averagePercentPerDay * weightedDurationMs(checkedAt, resetsAt, schedule) / DAY, 0, 100);
  const confidence = paceSource === 'recorded_history'
    ? historySampleCount >= 4 && historyObservedMs >= candidate.durationMs / 4
      ? 'HIGH'
      : 'MEDIUM'
    : averagePercentPerDay === null
      || elapsedMs < candidate.durationMs * (6 * HOUR / WEEK)
      ? 'LOW'
      : elapsedMs < candidate.durationMs * (DAY / WEEK)
        ? 'MEDIUM'
        : 'HIGH';

  return {
    name: definition.name,
    label: definition.label,
    kind: candidate.kind,
    usedPercent,
    remainingPercent,
    windowMs: candidate.durationMs,
    startedAt,
    resetsAt,
    remainingMs: resetsAt.getTime() - checkedAt.getTime(),
    averagePercentPerDay,
    averagePercentPerHour: averagePercentPerDay === null
      ? null
      : averagePercentPerDay / 24,
    paceSource,
    historySampleCount,
    historyObservedMs,
    schedule,
    usageProfile: profile,
    estimatedExhaustionAt,
    projectedUsedAtReset,
    exhaustsBeforeReset: estimatedExhaustionAt !== null
      && estimatedExhaustionAt.getTime() < resetsAt.getTime(),
    confidence,
    limitReached: usedPercent >= 100,
  };
}

function normalizeUsageWindows(data, checkedAt, timeZone, snapshots) {
  return {
    fiveHourUsage: normalizeUsageWindow(data, checkedAt, timeZone, {
      name: 'five_hour',
      label: '5-hour',
      targetMs: FIVE_HOURS,
      minimumMs: 3 * HOUR,
      maximumMs: 7 * HOUR,
    }, snapshots),
    weeklyUsage: normalizeUsageWindow(data, checkedAt, timeZone, {
      name: 'weekly',
      label: 'Weekly',
      targetMs: WEEK,
      minimumMs: 5 * DAY,
      maximumMs: 9 * DAY,
    }, snapshots),
  };
}

function projectedUsageAt(usageWindow, checkedAt, target) {
  if (!target) return null;
  if (usageWindow.averagePercentPerDay === null) return usageWindow.usedPercent;
  const weightedMs = weightedDurationMs(checkedAt, target, usageWindow.schedule);
  return clamp(
    usageWindow.usedPercent + usageWindow.averagePercentPerDay * weightedMs / DAY,
    0,
    100,
  );
}

function targetAtFor(usageWindow, checkedAt) {
  if (!usageWindow || usageWindow.averagePercentPerDay === null
    || usageWindow.averagePercentPerDay <= 0) return null;
  const targetAt = dateAfterWeightedDuration(
    checkedAt,
    (RESET_TARGET_PERCENT - usageWindow.usedPercent)
      / usageWindow.averagePercentPerDay * DAY,
    usageWindow.resetsAt,
    usageWindow.schedule,
  );
  return targetAt && targetAt < usageWindow.resetsAt ? targetAt : null;
}

function resetValuesAt(fiveHourUsage, weeklyUsage, checkedAt, target) {
  const valueAt = (usageWindow) => usageWindow && target < usageWindow.resetsAt
    ? projectedUsageAt(usageWindow, checkedAt, target)
    : null;
  return {
    fiveHourPercent: valueAt(fiveHourUsage),
    weeklyPercent: valueAt(weeklyUsage),
  };
}

function highestResetValue(values) {
  const candidates = [
    ['five_hour', values.fiveHourPercent],
    ['weekly', values.weeklyPercent],
  ].filter(([, value]) => value !== null);
  if (!candidates.length) return { window: null, value: null };
  const [window, value] = candidates.sort((a, b) => b[1] - a[1])[0];
  return { window, value };
}

function planningBoundaryFor(usageWindow, subscription) {
  if (subscription?.expiresAt && subscription.expiresAt < usageWindow.resetsAt) {
    return { at: subscription.expiresAt, type: 'subscription_expiry' };
  }
  return { at: usageWindow.resetsAt, type: 'natural_reset' };
}

// Express both pace and budget in wall-clock units over the same horizon.
// Do not cap projected demand at 100% when computing the required slowdown.
function planFor(usage, checkedAt, subscription) {
  const { at } = planningBoundaryFor(usage, subscription);
  const duration = at - checkedAt;
  const weekly = usage.name === 'weekly';
  const unit = weekly ? 'day' : 'hour';
  const units = duration / (weekly ? DAY : HOUR);
  const budget = units > 0 ? usage.remainingPercent / units : null;
  const pace = units > 0 && usage.averagePercentPerDay !== null
    ? usage.averagePercentPerDay * weightedDurationMs(checkedAt, at, usage.schedule) / DAY / units : null;
  const gapMs = usage.estimatedExhaustionAt
    ? Math.max(0, at - usage.estimatedExhaustionAt) : 0;
  const runwayMs = gapMs > 0 ? usage.estimatedExhaustionAt - checkedAt : null;
  const reductionPercent = usage.limitReached || pace === null ? null
    : pace > budget ? Math.ceil(100 * (1 - budget / pace) - 1e-9) : 0;
  return { unit, units, budget, pace, reductionPercent, gapMs, runwayMs };
}

function exhaustsBeforePlanningBoundary(usageWindow, subscription) {
  if (!usageWindow?.estimatedExhaustionAt) return false;
  return usageWindow.estimatedExhaustionAt < planningBoundaryFor(
    usageWindow,
    subscription,
  ).at;
}

function normalizeSubscription(data, checkedAt) {
  const candidate = data?.subscription?.subscription ?? data?.subscription;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;

  const planType = String(candidate.plan_type ?? candidate.planType ?? '').trim() || null;
  const willRenewValue = candidate.will_renew ?? candidate.willRenew;
  const willRenew = typeof willRenewValue === 'boolean' ? willRenewValue : null;
  const activeUntil = timestampDate(
    candidate.active_until
      ?? candidate.activeUntil
      ?? candidate.current_period_end
      ?? candidate.currentPeriodEnd,
  );
  const explicitExpiry = timestampDate(
    candidate.expires_at
      ?? candidate.expiresAt
      ?? candidate.expiry_at
      ?? candidate.expiryAt,
  );
  const expiresAt = explicitExpiry ?? (willRenew === false ? activeUntil : null);
  const renewsAt = willRenew === true ? activeUntil : null;
  if (!planType && willRenew === null && !activeUntil && !explicitExpiry) return null;

  return {
    planType,
    willRenew,
    activeUntil,
    expiresAt,
    renewsAt,
    remainingMs: expiresAt ? expiresAt.getTime() - checkedAt.getTime() : Number.NaN,
  };
}

function buildRecommendation(
  fiveHourUsage,
  weeklyUsage,
  credits,
  subscription,
  checkedAt,
  unidentifiedLimit,
) {
  const usableCredits = credits.filter((credit) => !credit.expiresAt || credit.remainingMs > 0);
  const nextSavedReset = usableCredits.find((credit) => credit.expiresAt) ?? usableCredits[0] ?? null;
  const usageWindows = [fiveHourUsage, weeklyUsage].filter(Boolean);
  const planningUsage = weeklyUsage ?? fiveHourUsage;
  const deadlines = [
    nextSavedReset?.expiresAt
      ? { at: nextSavedReset.expiresAt, type: 'banked_reset_expiry' }
      : null,
    subscription?.expiresAt
      ? { at: subscription.expiresAt, type: 'subscription_expiry' }
      : null,
  ].filter(Boolean).sort((left, right) => left.at - right.at);
  const decisionDeadline = deadlines[0] ?? null;
  const base = {
    targetPercent: RESET_TARGET_PERCENT,
    constrainingWindow: null,
    recommendedAt: null,
    projectionAt: null,
    deadlineAt: decisionDeadline?.at ?? null,
    deadlineType: decisionDeadline?.type ?? null,
    projectedUsagePercent: null,
    estimatedResetValuePercent: null,
    estimatedResetValues: {
      fiveHourPercent: null,
      weeklyPercent: null,
    },
  };

  if (subscription?.expiresAt && subscription.expiresAt <= checkedAt) {
    return {
      nextSavedReset,
      recommendation: {
        ...base,
        action: 'SUBSCRIPTION_EXPIRED',
        reason: 'The subscription has expired, so a banked reset should not be scheduled or redeemed.',
      },
    };
  }

  if (!usageWindows.length || unidentifiedLimit) {
    return {
      nextSavedReset,
      recommendation: {
        ...base,
        action: 'CHECK_USAGE',
        reason: unidentifiedLimit
          ? 'Codex reports a limit but the affected window is unclear. Check /usage before deciding.'
          : 'Five-hour and weekly usage data are unavailable, so reset timing cannot be estimated.',
      },
    };
  }

  if (!usableCredits.length) {
    const exhaustion = usageWindows
      .filter((usageWindow) => exhaustsBeforePlanningBoundary(usageWindow, subscription))
      .sort((a, b) => a.estimatedExhaustionAt - b.estimatedExhaustionAt)[0];
    const subscriptionEndsFirst = subscription?.expiresAt
      && usageWindows.some((usageWindow) => (
        planningBoundaryFor(usageWindow, subscription).type === 'subscription_expiry'
      ));
    return {
      nextSavedReset: null,
      recommendation: {
        ...base,
        action: 'NO_SAVED_RESET',
        constrainingWindow: exhaustion?.name ?? (subscriptionEndsFirst ? planningUsage.name : null),
        reason: exhaustion?.limitReached
          ? `${exhaustion.label} limit reached. No banked reset is available.`
          : exhaustion
          ? `${exhaustion.label} usage is projected to run out before its reset, but no banked reset is available.`
          : subscriptionEndsFirst
            ? 'Subscription access ends before the active usage window reaches its next natural reset, and no banked reset is available.'
          : 'The active usage windows are expected to reset before current usage runs out.',
      },
    };
  }

  const useful = usageWindows.filter((window) => window.plan.gapMs >= MIN_USEFUL_GAP);
  const atLimit = useful
    .filter((window) => window.usedPercent >= RESET_TARGET_PERCENT)
    .sort((a, b) => b.plan.gapMs - a.plan.gapMs)[0];
  if (atLimit) {
    const estimatedResetValues = resetValuesAt(
      fiveHourUsage,
      weeklyUsage,
      checkedAt,
      checkedAt,
    );
    return {
      nextSavedReset,
      recommendation: {
        ...base,
        action: 'USE_NOW',
        constrainingWindow: atLimit.name,
        recommendedAt: new Date(checkedAt),
        projectionAt: new Date(checkedAt),
        projectedUsagePercent: atLimit.usedPercent,
        estimatedResetValuePercent: atLimit.usedPercent,
        estimatedResetValues,
        reason: `${atLimit.label} usage is at least ${RESET_TARGET_PERCENT}%. Estimated downtime without a reset is ${formatDuration(atLimit.plan.gapMs)}.`,
      },
    };
  }

  const targetCandidate = useful
    .map((usageWindow) => ({
      usageWindow,
      targetAt: targetAtFor(usageWindow, checkedAt),
    }))
    .filter(({ targetAt }) => targetAt)
    .sort((a, b) => a.targetAt - b.targetAt)[0] ?? null;
  const latestUseAt = decisionDeadline?.at
    ? new Date(Math.max(
      checkedAt.getTime(),
      decisionDeadline.at.getTime() - EXPIRY_BUFFER,
    ))
    : null;
  const deadlineBeforeTarget = latestUseAt
    && (!targetCandidate || latestUseAt < targetCandidate.targetAt);
  const deadlineBeforePlanningReset = decisionDeadline?.at
    && decisionDeadline.at < planningUsage.resetsAt;

  if (targetCandidate && !deadlineBeforeTarget) {
    const estimatedResetValues = resetValuesAt(
      fiveHourUsage,
      weeklyUsage,
      checkedAt,
      targetCandidate.targetAt,
    );
    return {
      nextSavedReset,
      recommendation: {
        ...base,
        action: 'USE_NEAR_LIMIT',
        constrainingWindow: targetCandidate.usageWindow.name,
        recommendedAt: targetCandidate.targetAt,
        projectionAt: targetCandidate.targetAt,
        projectedUsagePercent: RESET_TARGET_PERCENT,
        estimatedResetValuePercent: RESET_TARGET_PERCENT,
        estimatedResetValues,
        reason: `${targetCandidate.usageWindow.label} usage reaches the near-limit target before its natural reset.`,
      },
    };
  }

  if (deadlineBeforeTarget && deadlineBeforePlanningReset) {
    const estimatedResetValues = resetValuesAt(
      fiveHourUsage,
      weeklyUsage,
      checkedAt,
      latestUseAt,
    );
    const constraint = targetCandidate?.usageWindow;
    const { window: valueWindow, value: estimatedResetValuePercent } = constraint
      ? { window: constraint.name, value: projectedUsageAt(constraint, checkedAt, latestUseAt) }
      : highestResetValue(estimatedResetValues);
    if (estimatedResetValuePercent <= 0 || (latestUseAt <= checkedAt && !useful.length)) {
      return {
        nextSavedReset,
        recommendation: {
          ...base,
          action: 'SKIP_EXPIRING_RESET',
          constrainingWindow: valueWindow,
          projectionAt: latestUseAt,
          projectedUsagePercent: estimatedResetValuePercent,
          estimatedResetValuePercent,
          estimatedResetValues,
          reason: 'No meaningful interruption is projected before the planning boundary.',
        },
      };
    }
    return {
      nextSavedReset,
      recommendation: {
        ...base,
        action: 'USE_BEFORE_EXPIRY',
        constrainingWindow: valueWindow,
        recommendedAt: latestUseAt,
        projectionAt: latestUseAt,
        projectedUsagePercent: estimatedResetValuePercent,
        estimatedResetValuePercent,
        estimatedResetValues,
        reason: decisionDeadline.type === 'subscription_expiry'
          ? 'Recheck before the subscription expires. Redeem only to avoid meaningful downtime.'
          : 'Recheck near the banked reset expiry. Redeem only to avoid meaningful downtime.',
      },
    };
  }

  const near = usageWindows.find((usage) => usage.usedPercent >= RESET_TARGET_PERCENT);
  const waiting = near ?? planningUsage;
  return {
    nextSavedReset,
    recommendation: {
      ...base,
      action: waiting.name === 'weekly' ? 'WAIT_FOR_WEEKLY_RESET' : 'WAIT_FOR_FIVE_HOUR_RESET',
      constrainingWindow: waiting.name,
      projectionAt: waiting.resetsAt,
      projectedUsagePercent: waiting.projectedUsedAtReset,
      reason: waiting.averagePercentPerDay === null
        ? 'There is not enough usage yet for a reliable pace estimate, and the banked reset outlives this window.'
        : 'No interruption of 15 minutes or more is projected. Keep the banked reset.',
    },
  };
}

function creditId(credit) {
  return String(credit?.id ?? credit?.credit_id ?? '');
}

export function normalizeReport(data, { now = new Date(), timeZone, history = [] } = {}) {
  validateTimeZone(timeZone);
  const checkedAt = new Date(now);
  if (!Number.isFinite(checkedAt.getTime())) throw new Error('Invalid value for --now.');

  const credits = (Array.isArray(data?.credits) ? data.credits : [])
    .filter((credit) => String(credit?.status || '').toLowerCase() === 'available')
    .map((credit) => {
      const expiresAt = timestampDate(credit?.expires_at ?? credit?.expiresAt);
      const remainingMs = expiresAt ? expiresAt.getTime() - checkedAt.getTime() : Number.NaN;
      return {
        id: creditId(credit),
        title: String(credit?.title || credit?.name || 'Reset credit'),
        expiresAt,
        remainingMs,
        urgency: urgencyFor(remainingMs),
      };
    })
    .sort((a, b) => {
      return (a.expiresAt?.getTime() ?? Infinity) - (b.expiresAt?.getTime() ?? Infinity) || 0;
    });

  const { fiveHourUsage, weeklyUsage } = normalizeUsageWindows(
    data,
    checkedAt,
    timeZone,
    history,
  );
  const subscription = normalizeSubscription(data, checkedAt);
  const source = data?.usage ?? data;
  const unidentifiedLimit = Boolean((source?.rate_limit ?? source?.rateLimit)?.limit_reached)
    && !fiveHourUsage?.limitReached && !weeklyUsage?.limitReached;
  for (const window of [fiveHourUsage, weeklyUsage].filter(Boolean)) {
    window.plan = planFor(window, checkedAt, subscription);
  }
  const { nextSavedReset, recommendation } = buildRecommendation(
    fiveHourUsage,
    weeklyUsage,
    credits,
    subscription,
    checkedAt,
    unidentifiedLimit,
  );
  return {
    checkedAt,
    timeZone,
    unidentifiedLimit,
    fiveHourUsage,
    weeklyUsage,
    subscription,
    nextSavedReset,
    recommendation,
    credits,
  };
}

function truncate(value, maximum) {
  const text = String(value);
  if ([...text].length <= maximum) return text;
  return `${[...text].slice(0, Math.max(0, maximum - 1)).join('')}…`;
}

export function availableCredits(report) {
  return report.credits.filter((credit) => !credit.expiresAt || credit.remainingMs > 0);
}

function terminalSafe(value) {
  return String(value)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function idLabel(id) {
  const safeId = terminalSafe(id);
  if (!safeId) return 'ID unavailable';
  const tail = safeId.includes('_') ? safeId.slice(safeId.lastIndexOf('_') + 1) : safeId;
  return `ID …${tail.slice(-8)}`;
}

function usageWindowJson(usage, paceUnit, subscription) {
  if (!usage) return null;
  const planningBoundary = planningBoundaryFor(usage, subscription);
  return {
    used_percent: usage.usedPercent,
    remaining_percent: usage.remainingPercent,
    limit_reached: usage.limitReached,
    plan: {
      unit: usage.plan.unit,
      sustainable_points_per_unit: rounded(usage.plan.budget),
      forecast_points_per_unit: rounded(usage.plan.pace),
      reduce_pace_percent: usage.plan.reductionPercent,
      estimated_runway_seconds: usage.plan.runwayMs === null ? null : Math.floor(usage.plan.runwayMs / 1000),
      estimated_downtime_seconds: Math.floor(usage.plan.gapMs / 1000),
    },
    window_minutes: usage.windowMs / MINUTE,
    started_at: usage.startedAt.toISOString(),
    resets_at: usage.resetsAt.toISOString(),
    resets_in: formatDuration(usage.remainingMs),
    ...(paceUnit === 'hour' ? {
      average_percent_per_hour: usage.averagePercentPerHour === null
        ? null
        : Number(usage.averagePercentPerHour.toFixed(2)),
    } : {
      average_percent_per_day: usage.averagePercentPerDay === null
        ? null
        : Number(usage.averagePercentPerDay.toFixed(2)),
    }),
    estimated_exhaustion_at: usage.estimatedExhaustionAt?.toISOString() ?? null,
    exhausts_before_reset: usage.exhaustsBeforeReset,
    planning_boundary_at: planningBoundary.at.toISOString(),
    planning_boundary_type: planningBoundary.type,
    exhausts_before_planning_boundary: exhaustsBeforePlanningBoundary(usage, subscription),
    projected_used_percent_at_reset: Number(usage.projectedUsedAtReset.toFixed(2)),
    projection_confidence: usage.confidence,
    pace_source: usage.paceSource,
    history_sample_count: usage.historySampleCount,
    usage_profile: {
      daytime_local_hours: '08:00-22:00',
      daytime_weight: 1.25,
      night_weight: 0.65,
      ...usageProfileJson(usage.usageProfile),
    },
  };
}

export function renderJson(report, { showIds = false } = {}) {
  const recommendation = report.recommendation;
  const output = {
    methodology_version: METHODOLOGY_VERSION,
    checked_at: report.checkedAt.toISOString(),
    time_zone: report.timeZone,
    unidentified_limit: report.unidentifiedLimit,
    subscription: report.subscription ? {
      plan_type: report.subscription.planType,
      will_renew: report.subscription.willRenew,
      active_until: report.subscription.activeUntil?.toISOString() ?? null,
      renews_at: report.subscription.renewsAt?.toISOString() ?? null,
      expires_at: report.subscription.expiresAt?.toISOString() ?? null,
      expires_in: report.subscription.expiresAt
        ? formatDuration(report.subscription.remainingMs)
        : null,
    } : null,
    five_hour_usage: usageWindowJson(report.fiveHourUsage, 'hour', report.subscription),
    weekly_usage: usageWindowJson(report.weeklyUsage, 'day', report.subscription),
    recommendation: {
      action: recommendation.action,
      target_percent: recommendation.targetPercent,
      constraining_window: recommendation.constrainingWindow,
      recommended_at: recommendation.recommendedAt?.toISOString() ?? null,
      projection_at: recommendation.projectionAt?.toISOString() ?? null,
      deadline_at: recommendation.deadlineAt?.toISOString() ?? null,
      deadline_type: recommendation.deadlineType,
      projected_usage_percent: recommendation.projectedUsagePercent === null
        ? null
        : Number(recommendation.projectedUsagePercent.toFixed(2)),
      estimated_reset_value_percent: recommendation.estimatedResetValuePercent === null
        ? null
        : Number(recommendation.estimatedResetValuePercent.toFixed(2)),
      estimated_reset_values: {
        five_hour_percent: recommendation.estimatedResetValues.fiveHourPercent === null
          ? null
          : Number(recommendation.estimatedResetValues.fiveHourPercent.toFixed(2)),
        weekly_percent: recommendation.estimatedResetValues.weeklyPercent === null
          ? null
          : Number(recommendation.estimatedResetValues.weeklyPercent.toFixed(2)),
      },
      reason: recommendation.reason,
    },
    next_saved_full_reset: report.nextSavedReset ? {
      title: report.nextSavedReset.title,
      expires_at: report.nextSavedReset.expiresAt?.toISOString() ?? null,
      expires_in: formatDuration(report.nextSavedReset.remainingMs),
      ...(showIds ? { id: report.nextSavedReset.id || null } : {}),
    } : null,
    available_count: availableCredits(report).length,
    credits: report.credits.map((credit) => ({
      title: credit.title,
      expires_at: credit.expiresAt?.toISOString() ?? null,
      time_left: formatDuration(credit.remainingMs),
      urgency: credit.urgency,
      ...(showIds ? { id: credit.id || null } : {}),
    })),
  };
  return `${JSON.stringify(output, null, 2)}\n`;
}

function formatFriendlyDate(date, timeZone) {
  if (!date || !Number.isFinite(date.getTime())) return 'an unknown time';
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(date);
}

function compactUsageState(usage, subscription) {
  if (!usage) return null;
  if (usage.limitReached) return { label: 'LIMIT REACHED', style: 'red' };
  if (exhaustsBeforePlanningBoundary(usage, subscription)) {
    return { label: 'AT RISK', style: 'red' };
  }
  if (usage.averagePercentPerDay === null) return { label: 'LEARNING', style: 'dim' };
  return { label: 'ON TRACK', style: 'green' };
}

function recommendationUsage(report) {
  return report.recommendation.constrainingWindow === 'five_hour'
    ? report.fiveHourUsage
    : report.recommendation.constrainingWindow === 'weekly'
      ? report.weeklyUsage
      : report.weeklyUsage ?? report.fiveHourUsage;
}

function compactResetValue(recommendation) {
  const values = recommendation.estimatedResetValues ?? {};
  const labels = [
    values.fiveHourPercent === null || values.fiveHourPercent === undefined
      ? null
      : `${Number(values.fiveHourPercent.toFixed(1))} five-hour points`,
    values.weeklyPercent === null || values.weeklyPercent === undefined
      ? null
      : `${Number(values.weeklyPercent.toFixed(1))} weekly points`,
  ].filter(Boolean);
  return labels.join(' and ');
}

export function compactDecision(report) {
  const recommendation = report.recommendation;
  const usage = recommendationUsage(report);
  const confidence = usage?.confidence ?? 'LOW';
  const recommendedAt = recommendation.recommendedAt;
  const future = recommendedAt && recommendedAt > report.checkedAt;
  const when = recommendedAt
    ? formatFriendlyDate(recommendedAt, report.timeZone)
    : null;
  const reached = [report.fiveHourUsage, report.weeklyUsage].filter((window) => window?.limitReached);
  if (reached.length && recommendation.action !== 'SUBSCRIPTION_EXPIRED'
    && (!recommendedAt || future)) {
    const last = reached.sort((a, b) => b.resetsAt - a.resetsAt)[0];
    const boundary = planningBoundaryFor(last, report.subscription);
    const wait = boundary.type === 'subscription_expiry'
      ? 'Subscription access ends before the natural reset.'
      : `Wait ${formatDuration(last.remainingMs)} until ${formatFriendlyDate(last.resetsAt, report.timeZone)}.`;
    return {
      title: reached.length === 2 ? 'BOTH LIMITS REACHED' : `${last.label.toUpperCase()} LIMIT REACHED`,
      style: 'red',
      next: wait + (report.nextSavedReset ? ' Save the banked reset.' : ' No banked reset is available.'),
    };
  }

  if (['USE_NEAR_LIMIT', 'USE_BEFORE_EXPIRY'].includes(recommendation.action) && future) {
    if (confidence === 'LOW') {
      return {
        title: 'NO ACTION NOW',
        style: 'green',
        next: `Recheck closer to ${when}; this forecast is low confidence.`,
      };
    }
    return {
      title: 'PLAN TO RECHECK',
      style: 'yellow',
      next: recommendation.action === 'USE_BEFORE_EXPIRY'
        ? recommendation.deadlineType === 'subscription_expiry'
          ? `Recheck near ${when}; redeem only if the reset value is worthwhile before the subscription ends.`
          : `Recheck near ${when}; redeem only if the reset value is still worthwhile.`
        : `Recheck near ${when}; redeem only if usage is still near its limit.`,
    };
  }

  if (['USE_NOW', 'USE_NEAR_LIMIT', 'USE_BEFORE_EXPIRY'].includes(recommendation.action)) {
    const value = compactResetValue(recommendation);
    return {
      title: 'BANKED RESET READY',
      style: 'yellow',
      next: value
        ? `Redeem now only if restoring about ${value} is useful to you.`
        : 'Redeem now only if restoring the eligible usage window is useful to you.',
    };
  }

  if (['WAIT_FOR_WEEKLY_RESET', 'WAIT_FOR_FIVE_HOUR_RESET'].includes(recommendation.action)) {
    const window = recommendation.action === 'WAIT_FOR_WEEKLY_RESET' ? 'weekly' : 'five-hour';
    return {
      title: 'NO ACTION NOW',
      style: 'green',
      next: usage?.usedPercent >= RESET_TARGET_PERCENT
        ? `Keep the banked reset. The ${window} limit resets in ${formatDuration(usage.remainingMs)}.`
        : `Let the ${window} limit reset naturally before using a banked reset.`,
    };
  }

  if (recommendation.action === 'SKIP_EXPIRING_RESET') {
    return {
      title: 'NO ACTION NEEDED',
      style: 'green',
      next: recommendation.deadlineType === 'subscription_expiry'
        ? 'No useful recovery is expected before the subscription expires.'
        : 'No useful recovery is expected before this banked reset expires.',
    };
  }

  if (recommendation.action === 'SUBSCRIPTION_EXPIRED') {
    return {
      title: 'SUBSCRIPTION EXPIRED',
      style: 'red',
      next: 'Renew the subscription before planning or redeeming a banked reset.',
    };
  }

  if (recommendation.action === 'NO_SAVED_RESET') {
    return {
      title: 'NO BANKED RESET AVAILABLE',
      style: exhaustsBeforePlanningBoundary(usage, report.subscription) ? 'yellow' : 'cyan',
      next: exhaustsBeforePlanningBoundary(usage, report.subscription)
        ? `${usage.label} capacity may run out before its reset. Slow your usage to make the remaining capacity last.`
        : report.subscription?.expiresAt
        ? `Subscription access ends ${formatFriendlyDate(report.subscription.expiresAt, report.timeZone)}; no banked reset is available.`
        : 'Continue using Codex; there is no banked reset to manage.',
    };
  }

  return {
    title: 'CHECK USAGE',
    style: 'cyan',
    next: recommendation.reason,
  };
}

const percentLeft = (usage) => usage.remainingPercent > 0 && usage.remainingPercent < 0.1
  ? '<0.1%' : `${Number(usage.remainingPercent.toFixed(1))}%`;

export function budgetText(usage, label = usage.label + ' budget') {
  const { budget, pace, unit, units } = usage.plan;
  if (budget === null || usage.limitReached) return null;
  const amount = (n) => n > 0 && n < 0.1 ? '<0.1' : Number(n.toFixed(1));
  if (units < 1) {
    const demand = pace === null ? 'learning pace' : `forecast ${amount(pace * units)} points`;
    return `${label} for the time left is ${amount(usage.remainingPercent)} points, ${demand}`;
  }
  const forecast = pace === null ? 'learning pace' : `forecast ${amount(pace)} points/${unit}`;
  return `${label} ${amount(budget)} points/${unit}, ${forecast}`;
}

export function renderStatus(report, { ascii = false, profile } = {}) {
  const fields = profile ? [profile] : [];
  const windows = [report.fiveHourUsage, report.weeklyUsage].filter(Boolean);
  for (const usage of windows) {
    const label = usage.name === 'weekly' ? 'Weekly' : '5h';
    const risk = usage.plan.gapMs > 0 ? ' !' : '';
    fields.push(`${label} ${usage.limitReached ? 'LIMIT REACHED' : percentLeft(usage) + risk}`);
  }
  if (!windows.length) fields.push('Usage unavailable');
  if (report.unidentifiedLimit) fields.push('Check /usage');
  const count = availableCredits(report).length;
  fields.push(`${count} reset${count === 1 ? '' : 's'}`);
  const reached = windows.filter((usage) => usage.limitReached);
  const next = reached.length
    ? reached.sort((a, b) => b.remainingMs - a.remainingMs)[0]
    : windows.sort((a, b) => a.remainingMs - b.remainingMs)[0];
  if (next) fields.push(`${next.label} resets in ${formatDuration(next.remainingMs)}`);
  if (report.subscription?.remainingMs <= 0) fields.push('Subscription expired');
  return fields.join(ascii ? ' | ' : ' · ') + '\n';
}

function renderCompactTable(report, options = {}) {
  const color = Boolean(options.color);
  const ascii = Boolean(options.ascii);
  const requestedWidth = Number(options.width);
  const width = Math.min(120, Math.max(40, Number.isFinite(requestedWidth) ? requestedWidth : 96));
  const framed = width >= 68;
  const contentWidth = framed ? width - 4 : width;
  const glyph = ascii
    ? { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', ml: '+', mr: '+', bullet: '*' }
    : { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│', ml: '├', mr: '┤', bullet: '•' };
  const paint = (value, ...styles) => color
    ? `${styles.map((style) => ANSI[style]).join('')}${value}${ANSI.reset}`
    : String(value);
  const line = (content = '') => {
    if (!framed) return content;
    const padding = Math.max(0, contentWidth - visibleLength(content));
    return `${glyph.v} ${content}${' '.repeat(padding)} ${glyph.v}`;
  };
  const border = (left, right) => `${left}${glyph.h.repeat(width - 2)}${right}`;
  const separator = () => framed ? border(glyph.ml, glyph.mr) : '';
  const output = [];
  const pushLine = (content = '') => output.push(line(content));
  const wrap = (value, firstPrefix = '', restPrefix = ' '.repeat(visibleLength(firstPrefix))) => {
    const words = terminalSafe(value).split(' ').filter(Boolean);
    const rows = [];
    let prefix = firstPrefix;
    let current = '';
    for (const word of words) {
      const maximum = Math.max(1, contentWidth - visibleLength(prefix));
      if (!current) {
        current = truncate(word, maximum);
      } else if (visibleLength(`${current} ${word}`) <= maximum) {
        current = `${current} ${word}`;
      } else {
        rows.push(`${prefix}${current}`);
        prefix = restPrefix;
        current = truncate(word, Math.max(1, contentWidth - visibleLength(prefix)));
      }
    }
    rows.push(`${prefix}${current}`);
    return rows;
  };
  const pushWrapped = (value, firstPrefix = '', restPrefix, ...styles) => {
    for (const row of wrap(value, firstPrefix, restPrefix)) pushLine(paint(row, ...styles));
  };
  const labelPrefix = (label) => `${label.padEnd(9)} `;
  const continuationPrefix = ' '.repeat(10);
  const numberLabel = (value) => Number.isInteger(value)
    ? String(value)
    : value.toFixed(1).replace(/\.0$/, '');

  if (framed) output.push(border(glyph.tl, glyph.tr));
  const checked = `checked ${formatFriendlyDate(report.checkedAt, report.timeZone)}`;
  const brand = options.profile ? `CODEXRESETS / ${options.profile}` : 'CODEXRESETS';
  if (visibleLength(brand) + visibleLength(checked) + 1 <= contentWidth) {
    const gap = ' '.repeat(contentWidth - visibleLength(brand) - visibleLength(checked));
    pushLine(`${paint(brand, 'bold')}${gap}${paint(checked, 'dim')}`);
  } else {
    pushWrapped(brand, '', '', 'bold');
    pushWrapped(checked, '', '', 'dim');
  }
  if (framed) output.push(separator());
  else pushLine();

  const decision = compactDecision(report);
  pushLine(paint(decision.title, 'bold', decision.style));
  pushWrapped(decision.next, labelPrefix('Next'), continuationPrefix);
  pushLine();

  const appendUsage = (usage) => {
    if (!usage) return;
    const state = compactUsageState(usage, report.subscription);
    pushWrapped(
      `${percentLeft(usage)} left ${glyph.bullet} ${numberLabel(usage.usedPercent)}% used`,
      labelPrefix(usage.label),
      continuationPrefix,
      'bold',
    );
    pushWrapped(
      `resets ${formatFriendlyDate(usage.resetsAt, report.timeZone)} (${formatDuration(usage.remainingMs)}) ${glyph.bullet} ${state.label}`,
      continuationPrefix,
      continuationPrefix,
      state.style,
    );
  };
  appendUsage(report.weeklyUsage);
  appendUsage(report.fiveHourUsage);
  const planning = report.weeklyUsage ?? report.fiveHourUsage;
  if (planning && budgetText(planning)) {
    pushWrapped(budgetText(planning), labelPrefix('Pace'), continuationPrefix);
  }
  if (!report.weeklyUsage && !report.fiveHourUsage) {
    pushWrapped('Usage data is unavailable in this response.', labelPrefix('Usage'), continuationPrefix, 'dim');
  }

  if (report.subscription) {
    const plan = report.subscription.planType ? `${terminalSafe(report.subscription.planType)} ` : '';
    const status = report.subscription.expiresAt
      ? report.subscription.remainingMs <= 0
        ? `expired ${formatFriendlyDate(report.subscription.expiresAt, report.timeZone)}`
        : `expires ${formatFriendlyDate(report.subscription.expiresAt, report.timeZone)} (${formatDuration(report.subscription.remainingMs)})`
      : report.subscription.renewsAt
        ? `renews ${formatFriendlyDate(report.subscription.renewsAt, report.timeZone)}`
        : report.subscription.activeUntil
          ? `period ends ${formatFriendlyDate(report.subscription.activeUntil, report.timeZone)} ${glyph.bullet} renewal unknown`
          : 'expiry unavailable';
    pushWrapped(
      `${plan}${status}`,
      labelPrefix('Plan'),
      continuationPrefix,
      report.subscription.expiresAt ? 'yellow' : 'dim',
    );
  }

  const forecastUsage = [report.fiveHourUsage, report.weeklyUsage]
    .filter((window) => window?.plan.runwayMs > 0)
    .sort((a, b) => a.plan.runwayMs - b.plan.runwayMs)[0];
  if (forecastUsage) {
    pushWrapped(
      `${forecastUsage.label} capacity may run out ${formatFriendlyDate(forecastUsage.estimatedExhaustionAt, report.timeZone)} ${glyph.bullet} ${forecastUsage.confidence}`,
      labelPrefix('Forecast'),
      continuationPrefix,
      forecastUsage.confidence === 'LOW' ? 'dim' : 'yellow',
    );
    pushWrapped(`Reduce ${forecastUsage.label.toLowerCase()} pace by about ${forecastUsage.plan.reductionPercent}% to stay within budget.`,
      continuationPrefix, continuationPrefix);
  }

  if (report.nextSavedReset) {
    const available = `${availableCredits(report).length} available`;
    const expiry = report.nextSavedReset.expiresAt
      ? `expires ${formatFriendlyDate(report.nextSavedReset.expiresAt, report.timeZone)}`
      : 'expiry unknown';
    pushWrapped(
      `${expiry} ${glyph.bullet} ${available}`,
      labelPrefix('Banked'),
      continuationPrefix,
      report.nextSavedReset.urgency === 'NOW' ? 'red' : 'yellow',
    );
  } else {
    pushWrapped('none available', labelPrefix('Banked'), continuationPrefix, 'dim');
  }

  if (framed) output.push(separator());
  else pushLine();
  if (!framed && !options.brief) {
    pushWrapped(
      'Widen the terminal to 68 columns and use --details, or use --format json.',
      labelPrefix('Full'),
      continuationPrefix,
      'dim',
    );
  } else {
    pushWrapped('rerun with --details', labelPrefix('Full'), continuationPrefix, 'dim');
  }
  const lowConfidence = [report.weeklyUsage, report.fiveHourUsage]
    .filter(Boolean)
    .some((usage) => usage.confidence === 'LOW');
  if (lowConfidence && !options.input && !options.record) {
    pushWrapped('codexresets --record', labelPrefix('Improve'), continuationPrefix, 'dim');
  }
  if (framed) output.push(border(glyph.bl, glyph.br));
  return `${output.join('\n')}\n`;
}

function renderDetailedTable(report, options = {}) {
  const color = Boolean(options.color);
  const ascii = Boolean(options.ascii);
  const requestedWidth = Number(options.width);
  const width = Math.min(120, Math.max(68, Number.isFinite(requestedWidth) ? requestedWidth : 96));
  const inner = width - 4;
  const glyph = ascii
    ? { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|', bullet: '*', fill: '#', empty: '-' }
    : { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│', bullet: '•', fill: '━', empty: '─' };
  const paint = (value, ...styles) => color
    ? `${styles.map((style) => ANSI[style]).join('')}${value}${ANSI.reset}`
    : String(value);
  const numberLabel = (value, decimals = 1) => Number.isInteger(value)
    ? String(value)
    : value.toFixed(decimals).replace(/\.0$/, '');
  const output = [];
  let secondary = false;
  const line = (value = '') => output.push(
    `${paint(glyph.v, 'dim')} ${secondary ? paint(stripAnsi(value), 'dim') : value}${' '.repeat(Math.max(0, inner - visibleLength(value)))} ${paint(glyph.v, 'dim')}`,
  );
  const wrap = (value, prefix = '', ...styles) => {
    const maximum = inner - visibleLength(prefix);
    let row = '';
    let first = true;
    for (const word of terminalSafe(value).split(' ')) {
      if (row && visibleLength(`${row} ${word}`) > maximum) {
        line(`${first ? prefix : ' '.repeat(visibleLength(prefix))}${paint(row, ...styles)}`);
        first = false;
        row = '';
      }
      row = row ? `${row} ${word}` : truncate(word, maximum);
    }
    line(`${first ? prefix : ' '.repeat(visibleLength(prefix))}${paint(row, ...styles)}`);
  };
  const sides = (left, right) => {
    if (visibleLength(left) + visibleLength(right) + 2 > inner) {
      wrap(stripAnsi(left));
      wrap(stripAnsi(right), '  ');
    } else {
      line(`${left}${' '.repeat(inner - visibleLength(left) - visibleLength(right))}${right}`);
    }
  };
  const section = (title, detail = '') => {
    line();
    sides(paint(title, 'bold'), detail);
  };
  const date = (at) => formatDate(at, report.timeZone, { seconds: false });
  const usable = availableCredits(report);
  const expired = report.credits.length - usable.length;
  const urgencyStyle = { NOW: 'red', SOON: 'yellow', TODAY: 'cyan', LATER: 'green', UNKNOWN: 'yellow', EXPIRED: 'dim' };

  output.push(paint(`${glyph.tl}${glyph.h.repeat(width - 2)}${glyph.tr}`, 'dim'));
  const heading = ['CODEXRESETS', options.profile, terminalSafe(report.subscription?.planType ?? '')]
    .filter(Boolean).join(' / ');
  sides(paint(truncate(heading, 36), 'bold'), paint(`Checked ${formatDate(report.checkedAt, report.timeZone, { seconds: false, weekday: false })}`, 'dim'));
  line();
  const windows = [report.weeklyUsage, report.fiveHourUsage].filter(Boolean);
  if (!windows.length) wrap('Usage data is unavailable in this response.');
  for (const usage of windows) {
    const state = compactUsageState(usage, report.subscription);
    const size = width < 80 ? 12 : 20;
    const remaining = Math.round(usage.remainingPercent / 100 * size);
    const bar = `${paint(glyph.fill.repeat(remaining), 'cyan')}${paint(glyph.empty.repeat(size - remaining), 'dim')}`;
    const left = paint(`${percentLeft(usage)} left`.padEnd(11), 'bold');
    sides(`${paint(usage.label.padEnd(7), 'bold')} ${bar}  ${left} ${formatDuration(usage.remainingMs)}`, paint(state.label, 'bold', state.style));
    sides(paint(`  ${numberLabel(usage.usedPercent)}% used`, 'dim'), paint(`Resets ${date(usage.resetsAt)}`, 'dim'));
  }
  const atRisk = windows.filter((window) => window.plan.gapMs > 0)
    .sort((a, b) => a.plan.runwayMs - b.plan.runwayMs);
  for (const usage of atRisk) {
    const plan = usage.plan;
    line();
    if (usage.limitReached) {
      sides(paint(`${usage.label} limit reached`, 'red', 'bold'), `Resets in ${formatDuration(usage.remainingMs)}`);
      continue;
    }
    sides(paint(`${usage.label} runway ~${formatDuration(plan.runwayMs)}`, 'bold', 'yellow'), `${usage.confidence} confidence`);
    wrap(`Estimated downtime without a reset is ${formatDuration(plan.gapMs)}.`);
    wrap(budgetText(usage));
    if (plan.reductionPercent) {
      wrap(`Reduce pace by about ${plan.reductionPercent}% to stay within budget.`, '', 'yellow');
    }
  }
  const budgetWindow = report.weeklyUsage ?? report.fiveHourUsage;
  if (budgetWindow && !atRisk.includes(budgetWindow) && budgetText(budgetWindow)) {
    line();
    wrap(budgetText(budgetWindow));
  }
  line();
  const nextExpiry = report.nextSavedReset?.expiresAt
    ? formatDuration(report.nextSavedReset.remainingMs)
    : null;
  const inventoryLabel = `BANKED RESETS   ${usable.length} AVAILABLE`;
  sides(paint(inventoryLabel, 'bold'), nextExpiry ? `Next expires in ${nextExpiry}`
    : usable.length ? 'Expiry unknown' : '');
  if (nextExpiry) sides(paint('  Next expiry', 'dim'), paint(date(report.nextSavedReset.expiresAt), 'dim'));
  if (report.subscription?.expiresAt || report.subscription?.renewsAt) {
    const expiry = report.subscription.expiresAt;
    const label = expiry ? (expiry <= report.checkedAt ? 'expired' : 'expires') : 'renews';
    wrap(`Subscription ${label} ${date(expiry ?? report.subscription.renewsAt)}`);
  }

  const recommendation = report.recommendation;
  const decision = compactDecision(report);
  const future = recommendation.recommendedAt > report.checkedAt;
  const lowConfidence = future && recommendationUsage(report)?.confidence === 'LOW';
  line();
  line(paint(glyph.h.repeat(inner), 'dim'));
  sides(paint(`> ${decision.title}`, 'bold', decision.style), paint(lowConfidence ? 'LOW CONFIDENCE' : 'NEXT ACTION', 'dim'));
  wrap(future && !windows.some((usage) => usage.limitReached)
    && ['USE_NEAR_LIMIT', 'USE_BEFORE_EXPIRY'].includes(recommendation.action)
    ? lowConfidence
      ? 'This forecast is low confidence. Recheck usage before deciding.'
      : recommendation.action === 'USE_NEAR_LIMIT'
        ? 'Keep the reset for now. Redeem only if usage is still near its limit when you recheck.'
        : 'Keep the reset for now. Recheck its value before the deadline.'
    : decision.next);
  if (recommendation.recommendedAt) {
    sides(paint(future ? 'RECHECK NEAR' : 'READY NOW', 'bold'), paint(date(recommendation.recommendedAt), 'bold', decision.style));
  }
  if (report.nextSavedReset && !nextExpiry) {
    wrap('Banked reset expiry is unknown. Check it in Codex.', '', 'yellow');
  }
  if (!options.details && !options.showIds) {
    line();
    sides(paint('Forecasts depend on usage pace.', 'dim'), paint('More with --details', 'dim'));
    output.push(paint(`${glyph.bl}${glyph.h.repeat(width - 2)}${glyph.br}`, 'dim'));
    return `${output.join('\n')}\n`;
  }
  line();
  line(paint(`DETAILS ${glyph.h.repeat(inner - 8)}`, 'dim'));
  secondary = true;
  section('DECISION', 'Forecast context');
  const values = recommendation.estimatedResetValues;
  const valueParts = [
    values.fiveHourPercent === null ? null : `5-hour ${numberLabel(values.fiveHourPercent)} points`,
    values.weeklyPercent === null ? null : `weekly ${numberLabel(values.weeklyPercent)} points`,
  ].filter(Boolean);
  if (valueParts.length) sides('EXPECTED RESET VALUE', valueParts.join(` ${glyph.bullet} `));
  if (recommendation.deadlineAt && report.nextSavedReset) {
    const subject = recommendation.deadlineType === 'subscription_expiry' ? 'subscription' : 'banked reset';
    wrap(recommendation.deadlineAt <= report.checkedAt
      ? `${subject} expired`
      : `${subject} expires in ${formatDuration(recommendation.deadlineAt - report.checkedAt)}`,
    '', 'yellow');
  }

  section('LIMIT STATUS', 'Exact reset dates / pace');
  const appendUsage = (usage, paceUnit) => {
    if (!usage) return;
    sides(`${usage.label} resets in ${formatDuration(usage.remainingMs)}`, date(usage.resetsAt));
    if (usage.averagePercentPerDay !== null) {
      const pace = paceUnit === 'hour' ? usage.averagePercentPerHour : usage.averagePercentPerDay;
      const basis = usage.usageProfile.learned ? 'personalized'
        : usage.paceSource === 'recorded_history' ? 'recorded delta' : 'day/night weighted';
      wrap(`${numberLabel(pace, 2)} points/${paceUnit} ${glyph.bullet} ${basis} ${glyph.bullet} ${usage.confidence} confidence`, '  ');
    } else {
      wrap('Collecting early-window data; forecast not yet available.', '  ');
    }
  };
  appendUsage(report.weeklyUsage, 'day');
  appendUsage(report.fiveHourUsage, 'hour');
  if (!report.weeklyUsage && !report.fiveHourUsage) wrap('Usage data is unavailable in this response.');
  if (report.subscription) {
    line();
    const subscription = report.subscription;
    const plan = terminalSafe(subscription.planType || 'Subscription');
    const status = subscription.expiresAt
      ? `${subscription.remainingMs <= 0 ? 'Expired' : 'Expires'} ${date(subscription.expiresAt)}`
      : subscription.renewsAt ? `Renews ${date(subscription.renewsAt)}` : '';
    sides(paint(`PLAN      ${plan}`, 'bold'), status);
  }

  section('BANKED RESETS', paint(`${usable.length} AVAILABLE`, 'bold', usable.length ? 'green' : 'cyan'));
  if (!usable.length) wrap('No banked resets are currently available.');
  // Available entries first; expired service rows remain visible but cannot be NEXT.
  const inventory = [...usable, ...report.credits.filter((credit) => credit.expiresAt && credit.remainingMs <= 0)];
  for (const [index, credit] of inventory.entries()) {
    const isExpired = credit.expiresAt && credit.remainingMs <= 0;
    const next = credit === report.nextSavedReset ? ` ${glyph.bullet} NEXT TO EXPIRE` : '';
    const title = `Banked reset ${String(index + 1).padStart(2, '0')}${credit.expiresAt ? next : ''}`;
    const status = isExpired ? 'EXPIRED'
      : credit.expiresAt ? `Expires in ${formatDuration(credit.remainingMs)}` : 'Expiry unknown';
    sides(paint(title, 'bold'), paint(status, isExpired ? 'dim' : 'bold', urgencyStyle[credit.urgency]));
    if (credit.expiresAt) wrap(date(credit.expiresAt), '  ', isExpired ? 'dim' : 'reset');
    else wrap('Check the expiry in Codex before planning a reset.', '  ', 'yellow');
    if (options.showIds) wrap(idLabel(credit.id), '  ', 'dim');
  }
  if (expired) wrap(`${expired} expired ${expired === 1 ? 'entry' : 'entries'} excluded from availability.`, '', 'dim');

  const milestones = [];
  const add = (at, label, style = 'cyan', estimate = false) => {
    if (at && at >= report.checkedAt) milestones.push({ at, label, style, estimate });
  };
  add(recommendation.recommendedAt, future ? 'RECHECK RESET VALUE' : 'USE BANKED RESET NOW', 'yellow', future);
  for (const usage of [report.fiveHourUsage, report.weeklyUsage].filter(Boolean)) {
    if (!usage.limitReached && exhaustsBeforePlanningBoundary(usage, report.subscription)) {
      add(usage.estimatedExhaustionAt, `${usage.label.toUpperCase()} CAPACITY RUNS OUT`, 'yellow', true);
    }
    add(usage.resetsAt, `${usage.label.toUpperCase()} LIMIT RESETS`, 'green');
  }
  add(report.nextSavedReset?.expiresAt, 'NEXT BANKED RESET EXPIRES', 'yellow');
  add(report.subscription?.expiresAt, 'SUBSCRIPTION EXPIRES', 'yellow');
  add(report.subscription?.renewsAt, 'SUBSCRIPTION RENEWS');
  milestones.sort((a, b) => a.at - b.at);
  if (milestones.length) {
    section('KEY MILESTONES', paint('Chronological', 'cyan'));
    for (const milestone of milestones) {
      const relative = milestone.at <= report.checkedAt ? 'NOW' : `IN ${formatDuration(milestone.at - report.checkedAt)}`;
      sides(milestone.label, relative);
      wrap(`${date(milestone.at)}${milestone.estimate ? ' (estimate)' : ''}`, '  ');
    }
  }
  line();
  wrap(`${report.timeZone} ${glyph.bullet} Forecasts depend on your usage pace.`, '', 'dim');
  output.push(paint(`${glyph.bl}${glyph.h.repeat(width - 2)}${glyph.br}`, 'dim'));
  return `${output.join('\n')}\n`;
}

export function renderTable(report, options = {}) {
  const requestedWidth = Number(options.width);
  const width = Math.min(120, Math.max(40, Number.isFinite(requestedWidth) ? requestedWidth : 96));
  if (options.showIds || (!options.brief && width >= 68)) return renderDetailedTable(report, options);
  return renderCompactTable(report, options);
}
