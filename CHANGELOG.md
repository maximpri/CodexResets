# Changelog

All notable changes to this project will be documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and releases use [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.1.0] - 2026-12-12

### Fixed

- Show reached limits and their natural reset times. Avoid offering a banked reset for interruptions shorter than 15 minutes.
- Watch both remaining-capacity bands even when the recommendation stays unchanged.
- Keep the history permission test independent of the system date.
- Parse banked-reset expiries consistently as ISO dates or Unix seconds/milliseconds, correcting app-server dates that previously appeared in January 1970.
- Exclude expired service entries from available counts in JSON and both terminal views; label them `EXPIRED` and never mark them as the next reset.

### Security

- Credential refreshes now replace permissive file modes with `0600` while retaining atomic writes and concurrent-update protection.
- Added a dependency-free CI secret scan that checks tracked and unignored files plus every reachable Git revision without printing matched values.
- Expanded repository ignores for common package-manager credentials, service-account files, private keys, and key stores.
- Sanitized explicitly requested terminal ID suffixes and common local paths in debug stacks.
- Added strict history schema validation, atomic mode-`0600` writes, bounded retention, and validated deletion.

### Added

- Daily and hourly budgets, estimated runway, expected downtime and a suggested pace reduction.
- A single-line status mode, separate account profiles, a native macOS menu bar, and configurable macOS and Linux desktop alerts.
- Local usage charts, personalized hour and weekday forecasts, recent and busy-session rates, and next-sample forecast accuracy.
- Subscription renewal and expiry reporting from signed Codex authentication claims, with private normalized JSON fields and a graceful optional-endpoint fallback.
- Subscription-aware banked-reset planning that caps recommendations at a non-renewing subscription's expiry without mistaking an automatic renewal date for lost access.
- Effective planning-boundary fields in JSON so usage forecasts remain distinct from an earlier subscription cutoff.
- Confirmation-gated banked-reset redemption through the documented Codex app-server operation, with exact-`yes` approval, UUID idempotency, safe non-interactive defaults, and an immediate post-redemption refresh.
- Quick installation from GitHub with Node.js version validation, optional user-local prefixes, revision pinning, disabled npm lifecycle scripts, and post-install verification.
- Weekly usage percentage, remaining capacity, and natural reset timing.
- Five-hour usage reporting and short-window constraint analysis.
- Day/night-weighted depletion estimates with confidence labels and timezone-aware peak usage.
- Smart banked-reset timing that accounts for whichever five-hour or weekly window reaches the 95% target first, plus banked-reset expiry and projected recovery value.
- Normalized five-hour usage, weekly usage, recommendation, and next-banked-reset data in JSON output.
- Opt-in sanitized usage history with 15-minute coalescing, 90-day retention, usage charts and forecast accuracy checks, and explicit deletion.
- Recorded-delta forecasts for both five-hour and weekly windows, with safe fallback to the day/night-weighted elapsed-window average.
- Sequential watch mode with material-change filtering, bounded retry backoff, and opt-in terminal-bell notifications.
- Forecast methodology, pace source, and history sample count in normalized JSON output.

### Changed

- Default live account reads now use Codex app-server with shared transport for approved redemption. Explicit custom-auth files retain the legacy direct-HTTPS path.
- Added an at-a-glance stats row for capacity left, natural reset countdown, and available banked resets. Remaining-capacity bars and the next action take visual priority; exact dates, calculations, and inventory details use a muted secondary style.
- Future actions now say `PLAN TO RECHECK`; forecast milestones are labeled as estimates. Removed the expiry legend and duplicate UTC dates.
- Advanced the forecast methodology to version 4 for subscription-aware budgets, learned usage patterns and downtime-based reset decisions.
- The default dashboard now fits a shorter terminal. Use `--details` for milestones, inventory and methodology, or `--brief` for a decision-first summary.
- Added a borderless layout for 40–67-column terminals, grouped help with examples, typo suggestions for long options, and a visible watch-mode status line.
- Standardized user-facing terminology on “banked reset,” removed the redundant checked-time milestone, and fixed repeated bullets on wrapped detail lines.
- Clarified that low-confidence future reset recommendations are provisional forecasts and documented the option to wait for a nearby natural weekly reset when uninterrupted capacity is unnecessary.
- Renamed the project to CodexResets, with `codexresets` as the primary package and command name. The previous command remains available as a compatibility alias.
- Renamed the default local history file to `codexresets-history.json`, with validated one-time migration from the previous filename.
- Custom credential-file paths receive separately scoped default history files.
- Offline fixture rendering ignores ambient history and remains deterministic.

## [1.0.0] - 2026-07-14

### Added

- Responsive color terminal report with local and UTC expiry times.
- Time-based urgency labels and deterministic offline rendering.
- Private-by-default table and JSON output.
- Safe session refresh with atomic credential updates and sanitized failures.
- Automated tests, CI, security policy, contribution guide, and synthetic fixtures.

### Changed

- Removed misleading cross-credit percentage bars and the ambiguous total-earned metric.
- Replaced the personal hard-coded time zone with automatic system detection.
