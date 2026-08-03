# Daily GitHub stats refresh, with history — design

Date: 2026-08-03
Status: reviewed (spec gate passed, findings incorporated)
Phase 2. Supersedes `2026-08-02-gh-stats-refresh-design.md`, whose domain requirements survive
verbatim; its storage half is obsolete now that SQLite is the store.

## Why

Stars are captured once at discovery and never refreshed. Measured 2026-08-02: 8 of 8 sampled
rows had drifted, and `re4/LibreCode` reads 1,040,442 stars against an actual 80. The six stat
columns exist and **0 of 7,527 rows are populated**. New requirement: retain a **history** of
stat changes so they can be graphed later.

## Goal

Code running unattended on LilBeast that refreshes every tracked repo's GitHub stats about once
a day, spreading API load, recording history honest enough to plot.

## Non-goals

The graphs, any UI, any change to the published CSV (13-column public contract).

**Accepted consequence, stated so it does not read as a bug later:** because `gone_at`/`archived`
are not in `CSV_COLUMNS`, a repo confirmed dead in this phase is still published on the public
site with its last known stats. That is the deliberate deferral, not an oversight.

## Naming — fixed here so isolated implementers cannot drift

| Thing | Name |
|---|---|
| Module | `src/refresh-stats.ts` |
| npm script | `refresh:stats` |
| History table | `repo_stats_history`, exported as `HISTORY_TABLE` from `src/schema-sql.ts` |
| Migration | `src/migrate-history.ts`, `npm run migrate:history` |
| Schema version | `SCHEMA_VERSION` 1 → **2** |
| systemd | `x-monitor-refresh.service` / `.timer` |

**All timestamps are UTC ISO-8601** (`toISOString()`) — `stats_checked_at`, `missing_since`,
`gone_at`, `first_seen_at`, `last_seen_at`. The box is America/Toronto and the ≥24h
gone-confirmation arithmetic runs straight through the November fall-back hour. Never
`toLocaleString()`, never `datetime('now','localtime')`.

## Design

### 1. History as validity intervals, not point observations

```sql
CREATE TABLE repo_stats_history (
    id            INTEGER PRIMARY KEY,
    repo_id       INTEGER NOT NULL REFERENCES repos(id),
    first_seen_at TEXT NOT NULL,   -- UTC ISO: value first observed
    last_seen_at  TEXT NOT NULL,   -- UTC ISO: value most recently confirmed
    stars         INTEGER,
    forks         INTEGER
);
CREATE INDEX repo_stats_history_repo_time ON repo_stats_history (repo_id, first_seen_at);
```

On a confirmed 200: no prior row → INSERT (`first = last = now`); values equal to the latest row
→ `UPDATE last_seen_at = now`; values differ → INSERT a new row.

Why intervals rather than a single `observed_at`: `repos.stats_checked_at` is a *scalar*, so a
point-observation table cannot distinguish "checked daily and genuinely flat" from "unreachable
for eighteen days". §3 deliberately does not stamp `stats_checked_at` on a transient failure, so
a week-long outage or an expired PAT would render as a flat line — a chart that lies, which is
worse than no chart. With intervals, a gap between row N's `last_seen_at` and row N+1's
`first_seen_at` is an **explicit unobserved window** a chart can draw as dashed, and "confirmed
unchanged through T" is a fact in the table rather than an unsupported inference.

Row volume is identical to append-on-change: one row per actual change.

**No seeding step.** Stamping today's timestamp on star counts captured months ago at discovery
would assert something false for essentially every row — and for the motivating example it would
record `re4/LibreCode` at 1,040,442 stars *as of today*, then write 80 within 24 hours, putting a
million-star cliff that never happened into the very table meant for graphing. The first
confirmed observation inserts a row anyway (no prior row to compare), so every repo acquires an
honest origin within one sweep.

**Why not a row per repo per day:** ~2.75M rows/year ≈ 200 MB/year is survivable alone, but the
14 rolling `VACUUM INTO` snapshots multiply it to ~2.8 GB in year one and ~14 GB by year five —
and `VACUUM INTO` runs synchronously inside the process driving Chrome, so its duration is a
stall on the CDP connection that grows linearly with the file.

### 2. Selection — staleness ordering, dead repos demoted not excluded

```sql
SELECT … FROM repos
WHERE gone_at IS NULL OR stats_checked_at < datetime('now', '-7 days')
ORDER BY stats_checked_at IS NOT NULL, stats_checked_at, id
LIMIT ?
```

Goned repos are **demoted to weekly, never excluded**. Excluding them would mean they can never
return a 200, which would make §3's resurrection clause unreachable dead code: a repo flipped
private for 25 hours gets `gone_at` set and then stays dead forever after returning public, with
no error and no path back. Weekly re-checks cost ~0.6% of the budget and keep resurrection
reachable.

Slice size is `min(ceil(total / 24), 1000)`, recomputed per run, with `slice_capped` in the
summary. The cap matters because the token is **shared with `discover`'s own `fetchRepoInfo`
lookups**: uncapped growth to a 24k corpus means a 1,000/hr slice, and beyond that the refresher
consumes the whole limit and `discover` starts taking 403s on new repos and silently stops
resolving them — a data-loss path in the primary pipeline caused by a background job. When the
cap binds, a full sweep stops completing in 24h, which is the signal that cadence needs
rethinking, arriving as data rather than as an incident.

Fetches are sequential with a small delay; bursting approaches GitHub's secondary limit, and a
secondary-limit 403 is dangerous (§3).

### 3. Failure classification — never mistake an outage for a deletion

- Discriminated result: `ok | not-found | rate-limited | auth-failed | transient`.
- Any non-200/non-404 leaves the row untouched **and does not stamp `stats_checked_at`**, so
  staleness ordering retries it first next hour. Retry is free and self-healing.
- `gone_at` only on a 404 confirmed **twice, ≥24h apart** (`missing_since` records the first).
  A 404 *does* stamp `stats_checked_at`, so the confirmation window falls out of the staleness
  ordering for free rather than needing its own scheduler.
- A confirmed 200 **clears** `missing_since` and `gone_at`. Reachable because of §2's demotion.
- Circuit breaker: if the 200-rate over **attempted** rows (not selected) is under 50%, write
  nothing and exit non-zero. "Attempted" matters: an abort on `auth-failed` after one request
  must not read as 1/314, and a run that legitimately stops on `rate-limited` after 300 successes
  must not read as a failure.
- Never sleep-until-reset inside an hourly job; stop and let the next hour resume.

### 4. Writes — the transaction contains no I/O

**Invariant, load-bearing:** all HTTP happens **outside** the transaction. The transaction is
built from data already in memory and contains no I/O of any kind. One `BEGIN IMMEDIATE` per
run, applying `UPDATE repos SET … WHERE id = ?` plus history inserts/updates. Not chunked —
chunking multiplies lock-acquisition windows against `discover` and buys nothing, since each
row's update is independent and partial application is benign.

The reason this is stated so bluntly: an agent that opens `tx()` and then fetches inside it holds
the write lock for the whole 10–15 minute run. `discover-repos.ts` calls `insertRepos`, which is
`tx()` → `BEGIN IMMEDIATE` → blocked → `busy_timeout` 5s → `SQLITE_BUSY` → throws → `runOnce`'s
catch logs "fatal" and returns 1, **discarding the entire scrape and its LLM spend**, every hour,
with the unit still green.

With the invariant held: ~314 UPDATEs plus a few inserts is sub-100 ms against a 5,000 ms
timeout, versus `discover`'s ~1 ms write every ~15 min — a ~50× margin.

`language` refreshes only on a confirmed 200 and is never cleared by a failure. LLM-owned columns
(`description`, `domain`, `subdomain`, `repo_type`, `platforms`, `targets`, `is_resource_list`)
are untouchable — enforced by a typed patch (`Pick<>` over a `GITHUB_OWNED` tuple), not prose.

Renames are **not** applied; GitHub's permanent 301 means the stored name keeps resolving. Drift
is counted in the summary as a log-only signal.

### 5. Observability

- Exit non-zero on abort so `systemctl --user list-units --failed` surfaces it.
- One JSON line per run: `checked/updated/history_rows/unchanged/gone/resurrected/renamed/errors/rate_remaining/duration_ms/slice_capped/history_rows_total`.
- **Coverage, not max-age**: "N of M checked in the last 26h". One permanently unfetchable repo
  pins a max-age metric at infinity forever, so it stops carrying information on day two.

### 6. The refresher also takes the daily backup

`dailyBackup` is called unconditionally at the start of each refresher run. `discover` calls it
only after its `resolved.length === 0` early return, so **on a day when no cycle discovers
anything, no snapshot is taken at all**. The shipped `backupDb` is already race-safe for two
callers (per-pid scratch file plus rename) and its `existsSync` skip means only the first caller
each day pays the cost.

### 7. Schedule

`OnCalendar=hourly`, `Persistent=true`, `RandomizedDelaySec=300` to decorrelate from `discover`,
`TimeoutStartSec=25min`, plus an internal ~15 min deadline after which the run writes what it has
and exits 0. `WorkingDirectory=%h/x-monitor` is mandatory (`dotenv` resolves `.env` from cwd).
`ExecStart=/usr/bin/npm`, matching the existing units.

### 8. Migration and cutover

`SCHEMA_VERSION` goes 1 → 2, and `openDb` asserts **exact equality**, so both deploy orders break
— and one breaks silently. `discover` calls `openDb` *inside* `runOnce`, re-asserting every ~15
minutes, and `main()`'s `--timer` loop ignores the return code:

- **Migrate first, old code running:** every cycle throws at `openDb`, logs `ERROR [db]`, returns
  1, sleeps 15 min, repeats forever. `list-units --failed` stays **empty** and the unit stays
  `active` — discovery is dead until someone reads the journal.
- **Ship code first, not migrated:** same silent loop for `discover`; the publish at least fails
  loudly because `export-csv.ts` throws and `set -e` aborts.

Required order: stop `x-monitor-discover` → disable the publish timer if the window spans 10:00 →
`VACUUM INTO` snapshot → ship code → `npm run migrate:history` → verify → start discover → watch
one cycle → enable `x-monitor-refresh.timer` → watch one refresh run.

The migration wraps its DDL **and** the `PRAGMA user_version = 2` bump in `tx()` — SQLite makes
both transactional, so it is genuinely all-or-nothing. `openDb` must give **two distinct
messages** for "DB older than code (run the migration)" versus "code older than DB (redeploy)";
at 2am those need different remedies.

Also in this phase: add `PRAGMA foreign_keys = ON` to `openDb`. There is no such pragma anywhere
in `src/` today, so `REFERENCES repos(id)` would be pure documentation.

## Settled during review

**Q1** interval history, no seed. **Q2** no extra columns — GitHub's `watchers_count` is an alias
of `stargazers_count` (the real figure is `subscribers_count`), and `open_issues` changes almost
daily on active repos, which would defeat append-on-change. `ALTER TABLE … ADD COLUMN` is cheap
and NULL-safe, so deferring costs nothing. **Q3** no retention policy; emit `history_rows_total`
and revisit at ~1 GB — growth tracks change events, not time, so a policy today guesses at the
wrong variable. **Q4** sufficient, conditional on §4's invariant. **Q5** let the sweep fix
`re4/LibreCode`; a special case is permanent code for a problem that self-heals in 24h.
**Q6** recompute per run, capped at 1,000.
