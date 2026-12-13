---
name: check-codex-resets
description: Check Codex usage, sustainable daily budgets, five-hour and weekly reset times, saved usage history and banked reset expiry. Use for pacing, usage alerts, comparisons with Codex Analytics or consuming a due banked reset with fresh explicit permission.
---

# Check Codex Resets

Use the bundled CLI to read the authenticated Codex account. Its default live path asks the
authenticated Codex app-server for `account/rateLimits/read`; this keeps account selection and
session refresh inside Codex instead of duplicating browser-facing ChatGPT requests. Keep reports
observational unless a reset is due and the user explicitly approves the irreversible action at the
live confirmation prompt.

## Check usage

Run from this skill directory so the launcher path resolves reliably:

```bash
./scripts/codexresets.sh --format json
```

Pass `--timezone <IANA name>` when the user specifies a timezone. Otherwise, allow the script to use the system timezone. Use `--profile <name>` only when the user requests that profile. Never fall back to another account. Named profiles, status, menu, JSON, redirected I/O, offline input, fixed-time reports and `--no-redeem-prompt` cannot consume a reset.

For a weekly reset question, read only `weekly_usage` and lead with:

- `weekly_usage.resets_at`, converted to the requested or reported `time_zone`
- `weekly_usage.resets_in`
- `weekly_usage.remaining_percent`

If `weekly_usage` is `null`, say that the live response does not contain a weekly window. Do not substitute any credit-expiry date.

Keep these concepts separate:

- `weekly_usage.resets_at`: the plan's weekly usage-window reset
- `five_hour_usage.resets_at`: the rolling five-hour usage-window reset
- `next_saved_full_reset.expires_at`: when a banked reset coupon expires
- purchased or auto-reload credits: a separate balance not fetched by this plugin

## Plan and monitor usage

For questions about finishing work, lead with the window with the shortest estimated runway.
Read each window's `plan` for its sustainable points per unit, forecast demand and suggested
pace reduction. A null runway means no early exhaustion estimate is available. At zero remaining,
give the natural reset time. When `unidentified_limit` is true, direct the user to `/usage`.
Compare projected downtime with the natural reset before discussing a banked reset. The CLI
requires a projected gap of at least 15 minutes to offer redemption.

For saved history, use `--history --format json`. Describe `backtest.mean_absolute_error_points`
as average next-sample error in percentage points. For read-only alerts, use
`--watch 15m --no-redeem-prompt` with optional `--thresholds 25,10,5`. Add `--notify` for requested
desktop alerts, `--bell-only` for an audible terminal signal, or `--record` to save local history
when requested.

When comparing with Codex Analytics, compare its **Weekly usage limit / Resets** date only to `weekly_usage.resets_at`. Explain that 12:15 AM and 00:15 are the same local time.

## Ask before using a due reset

Use this workflow whenever the user asks to monitor, use, or automatically handle a banked reset:

1. Start the checker in a persistent interactive PTY. Use `./scripts/codexresets.sh --color never` for a one-time due check. When the user asks to wait or monitor until it is time, use `./scripts/codexresets.sh --watch 15m --record --color never` and leave the session running. Do not use JSON output.
2. Let the CLI evaluate whether `USE NOW`, `USE NEAR LIMIT`, or `USE BEFORE EXPIRY` is due.
3. If no confirmation prompt appears, report the recommendation and stop. Never consume early.
4. When the CLI prints `Type "yes" to consume one banked reset now:`, leave the PTY waiting. Tell the user the projected reset value and that consumption is permanent, then ask whether to proceed.
5. Do not write `yes` to the PTY until the user gives fresh, explicit approval after seeing that prompt. A standing instruction such as "use it when due" is not approval for this step.
6. If the user approves, write `yes\n` to the same PTY session. If the user declines, write `no\n` or terminate the waiting process.
7. Read the refreshed report emitted after success and tell the user which usage windows changed.

Never call `account/rateLimitResetCredit/consume` directly from the agent. The bundled CLI owns exact-`yes` confirmation, UUID idempotency, outcome handling, and the post-redemption refresh. If the PTY session is lost, rerun the table command and ask again when the prompt reappears.

## Handle failures

If credentials are unavailable, tell the user to run `codex login`. If the local Codex app-server
cannot start or its account-limits request fails, confirm `codex --version` works and that the CLI
is signed into the same ChatGPT account. If usage data is missing, state that directly instead of
estimating from history or banked credits.

Do not use `--show-ids` unless the user explicitly requests diagnostic identifiers.

## Bundled launcher

`./scripts/codexresets.sh` invokes the standalone CodexResets CLI installed by the quick installer. It accepts the CLI options, including `--format json`, `--timezone`, `--record`, `--history`, `--watch`, and `--no-redeem-prompt`.
