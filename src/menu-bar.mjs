import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SafeError } from './errors.mjs';
import { availableCredits, budgetText, compactDecision, formatDuration } from './report.mjs';

const source = fileURLToPath(new URL('./MenuBar.swift', import.meta.url));
const interval = (options) => options.watchMs ?? 15 * 60_000;
const points = (value) => Number(value.toFixed(1));
const left = (value) => value > 0 && value < 1 ? '<1%' : `${points(value)}%`;
const title = ({ profile, input }) => ['CodexResets', profile, input && 'Offline preview']
  .filter(Boolean).join('  ·  ');

// Build an allowlist instead of serializing the account response or the CLI's
// JSON output. The native process only receives what the user sees.
export function menuSnapshot(report, options = {}) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: report.timeZone, month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
  const when = (at) => formatter.format(at);
  const sections = [{
    title: title(options),
    lines: [`Checked ${when(report.checkedAt)}  ·  Every ${formatDuration(interval(options))}`],
  }];
  const status = [];
  for (const usage of [report.fiveHourUsage, report.weeklyUsage]) {
    if (!usage) continue;
    const { plan, remainingPercent, limitReached } = usage;
    const remaining = left(remainingPercent);
    status.push(`${usage.name === 'weekly' ? 'W' : '5h'} ${remaining}`);
    const lines = [`Resets ${when(usage.resetsAt)}  ·  ${formatDuration(usage.remainingMs)}`];
    if (!limitReached && plan.budget !== null) {
      lines.push(budgetText(usage, 'Budget'));
      if (plan.runwayMs > 0) {
        lines.push(`Est. runway ${formatDuration(plan.runwayMs)}  ·  ${usage.confidence.toLowerCase()} confidence`);
        if (plan.reductionPercent) lines.push(`Reduce pace by ${plan.reductionPercent}% to stay within budget.`);
      }
    }
    sections.push({
      title: `${usage.label}  ·  ${limitReached ? 'Limit reached' : remaining + ' left'}`,
      percent: remainingPercent,
      style: limitReached ? 'red' : plan.gapMs > 0 ? 'yellow' : 'blue',
      lines,
    });
  }
  const next = report.nextSavedReset;
  const banked = next?.expiresAt ? `Next expires ${when(next.expiresAt)}` : 'Expiry unknown';
  sections.push({
    title: `Banked resets  ·  ${availableCredits(report).length} available`,
    lines: next ? [banked] : [],
  });
  const decision = compactDecision(report);
  const advice = [decision.next];
  if (report.recommendation.recommendedAt && report.recommendation.recommendedAt <= report.checkedAt) {
    advice.push('This menu is read-only. Use an interactive terminal to review a reset.');
  }
  sections.push({ title: decision.title, lines: advice, style: decision.style });
  return { status: status.join('  ') || 'Codex —', sections };
}

export async function runMenuBar(options, {
  buildReport, onReport, platform = process.platform, spawnImpl = spawn,
}) {
  if (platform !== 'darwin') throw new SafeError('--menu-bar requires macOS.');
  const unavailable = new SafeError(
    'Could not run the menu bar. Check your macOS desktop session and Xcode Command Line Tools.',
  );
  let child;
  try {
    child = spawnImpl('/usr/bin/swift', [source], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    });
  } catch {
    throw unavailable;
  }

  const commands = createInterface({ input: child.stdout });
  let busy = false;
  let stopped = false;
  let timer;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    commands.close();
    child.stdin.end();
  }

  async function refresh() {
    if (busy || stopped) return;
    busy = true;
    clearTimeout(timer);
    let snapshot;
    try {
      const report = await buildReport(options);
      if (stopped) return;
      snapshot = menuSnapshot(report, options);
      await onReport(report);
    } catch {
      snapshot = {
        status: 'Codex !',
        sections: [{
          title: title(options),
          lines: [
            'Unable to refresh limits.',
            options.input ? 'Check your offline input.' : 'Check Codex sign-in and connectivity.',
            `Retrying in ${formatDuration(interval(options))}.`,
          ],
        }],
      };
    } finally {
      busy = false;
    }
    if (!stopped) {
      child.stdin.write(`${JSON.stringify(snapshot)}\n`);
      timer = setTimeout(refresh, interval(options));
    }
  }

  // The first refresh request is a handshake after Swift finishes starting up.
  commands.on('line', (command) => { if (command === 'refresh') void refresh(); });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.once(signal, stop);
  try {
    await new Promise((resolve, reject) => {
      child.stdin.on('error', stop);
      child.once('error', () => reject(unavailable));
      child.once('close', (code, signal) => {
        if (code === 0 || (signal && stopped)) resolve();
        else reject(unavailable);
      });
    });
  } finally {
    for (const signal of signals) process.removeListener(signal, stop);
    stop();
  }
}
