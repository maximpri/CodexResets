import { execFile } from 'node:child_process';
import { SafeError } from './errors.mjs';

const MINUTE = 60_000;
const DEFAULT_THRESHOLDS = [25, 10, 5];

export function parseThresholds(value) {
  const parts = String(value).split(',').map((part) => part.trim());
  if (parts.some((part) => !/^[1-9]\d?$/.test(part))) {
    throw new SafeError('--thresholds requires comma-separated whole percentages from 1 to 99, such as 25,10,5.');
  }
  return [...new Set(parts.map(Number))].sort((a, b) => b - a);
}

// Messages are composed from fixed text and numbers. Pass the message as a
// separate argument, never as shell or AppleScript source.
export function notifyDesktop(message, { platform = process.platform, run = execFile } = {}) {
  const script = 'on run argv\n  display notification (item 1 of argv) with title "CodexResets"\nend run';
  const command = platform === 'darwin'
    ? ['/usr/bin/osascript', ['-e', script, message]]
    : platform === 'linux'
      ? ['notify-send', ['--app-name=CodexResets', '--', 'CodexResets', message]]
      : null;
  return new Promise((resolve, reject) => {
    if (!command) {
      reject(new SafeError('Desktop notifications require macOS or Linux.'));
      return;
    }
    run(...command, { timeout: 5_000, shell: false }, (error) => {
      if (error) reject(new SafeError('Could not send a desktop notification.'));
      else resolve();
    });
  });
}

function timeBucket(at, now) {
  if (!at) return null;
  const minutes = (at - now) / MINUTE;
  if (minutes <= 0) return 'now';
  if (minutes <= 15) return '15 minutes';
  if (minutes <= 60) return '1 hour';
  if (minutes <= 360) return '6 hours';
  if (minutes <= 1440) return '24 hours';
  return 'later';
}

function usageState(usage, subscription, thresholds) {
  if (!usage) return null;
  const remaining = usage.remainingPercent;
  const end = Math.min(+usage.resetsAt, subscription?.expiresAt ?? Infinity);
  return {
    remaining,
    band: remaining === 0 ? 0 : Math.min(100, ...thresholds.filter((t) => remaining <= t)),
    reset: +usage.resetsAt,
    risk: usage.plan ? usage.plan.gapMs > 0
      : Boolean(usage.estimatedExhaustionAt && usage.estimatedExhaustionAt < end),
  };
}

function alertState(report, thresholds) {
  const { checkedAt, recommendation, subscription, nextSavedReset, credits } = report;
  return {
    fiveHour: usageState(report.fiveHourUsage, subscription, thresholds),
    weekly: usageState(report.weeklyUsage, subscription, thresholds),
    action: recommendation.action,
    window: recommendation.constrainingWindow,
    recheck: timeBucket(recommendation.recommendedAt, checkedAt),
    deadline: recommendation.deadlineAt?.getTime(),
    deadlineType: recommendation.deadlineType,
    subscriptionExpiry: subscription?.expiresAt?.getTime(),
    renewal: subscription?.renewsAt?.getTime(),
    willRenew: subscription?.willRenew,
    expiry: nextSavedReset?.expiresAt?.getTime(),
    urgency: timeBucket(nextSavedReset?.expiresAt, checkedAt),
    available: credits?.filter((credit) => !credit.expiresAt || credit.expiresAt > checkedAt).length
      ?? Number(Boolean(nextSavedReset)),
  };
}

function usageChange(label, before, after) {
  if (!after) return before ? label + ' usage unavailable.' : null;
  const left = Number(after.remaining.toFixed(1));
  const status = after.remaining === 0 ? 'limit reached' : (left || 'under 0.1') + '% left';
  if (!before) return label + ' usage restored, ' + status + '.';
  if (Math.abs(after.reset - before.reset) > MINUTE) {
    return label + ' reset time changed, ' + status + '.';
  }
  if (before.band !== after.band) return label + ' ' + status + '.';
  if (before.risk !== after.risk) {
    return after.risk ? label + ' capacity may run out early.' : label + ' forecast improved.';
  }
  return null;
}

function changeMessage(previous, next) {
  const messages = [
    usageChange('5-hour', previous.fiveHour, next.fiveHour),
    usageChange('Weekly', previous.weekly, next.weekly),
  ].filter(Boolean);
  if (next.available !== previous.available) {
    messages.push(next.available + ' banked reset' + (next.available === 1 ? '' : 's') + ' available.');
  }
  if (next.urgency !== previous.urgency || next.expiry !== previous.expiry) {
    if (next.urgency && next.urgency !== 'later' && next.urgency !== 'now') {
      messages.push('Banked reset expires within ' + next.urgency + '.');
    } else if (next.available === previous.available) {
      messages.push('Banked reset expiry changed.');
    }
  }
  if (next.subscriptionExpiry !== previous.subscriptionExpiry || next.renewal !== previous.renewal
    || next.willRenew !== previous.willRenew) {
    messages.push('Subscription timing changed.');
  }
  if (next.action !== previous.action || next.window !== previous.window
    || next.recheck !== previous.recheck || next.deadline !== previous.deadline
    || next.deadlineType !== previous.deadlineType) {
    if (next.recheck === 'now') messages.push('Check your reset options now.');
    else if (!messages.length) messages.push('Your usage plan changed. Check CodexResets.');
  }
  return messages.join(' ');
}

// Each watch process owns its own baseline. A jump across several boundaries
// produces one update. A post-redemption refresh advances it without an alert.
export function createAlerts(options, dependencies = {}) {
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const deliver = dependencies.notifyDesktop ?? notifyDesktop;
  const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
  let previous;
  let warned = false;
  return async (report, { silent = false } = {}) => {
    const next = alertState(report, thresholds);
    const message = previous && changeMessage(previous, next);
    previous = next;
    if (message === '') return false;
    if (!message || silent) return true;
    if (options.notify && stdout.isTTY) stderr.write('\u0007');
    if (options.desktopNotify) {
      try {
        await deliver(message);
      } catch {
        if (!warned) {
          stderr.write('Warning: desktop notification failed. Check notification permissions or notify-send on Linux. Watching continues.\n');
          warned = true;
        }
      }
    }
    return true;
  };
}
