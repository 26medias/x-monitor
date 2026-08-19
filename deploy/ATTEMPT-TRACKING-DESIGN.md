# Design: attempt tracking + cumulative death budget (NOT YET BUILT)

Status: designed and reviewed through two adversarial gates by three reviewers
(correctness, migration-safety, calibration). **No behaviour is implemented.** The
supporting fixes that came out of the same review — the migrate-history version
pinning, discover's UNRECOVERABLE_EXIT, and the systemd alerting — ARE shipped.

Resume here. Everything below survived a gate; the rejected earlier designs are kept
because knowing *why* they were rejected is most of the value.

---

# Spec: per-row attempt counter (v3) + cumulative death-rate guard

Repo: `/home/julien/Projects/x-monitor`, branch `feat/sqlite-store`, uncommitted.
Runs as a systemd appliance on LilBeast: `discover` loops every ~15 min, `refresh:stats`
hourly, `publish` daily 10:00 ET.

## Background — the class of bug this closes

Four rounds of review established one invariant, now in CLAUDE.md:

> A guard may refuse a decision, but must never refuse the check.

Three shipped wedges had the same shape: a run-level condition declines to write, the
unwritten rows keep `stats_checked_at` NULL, `SELECT_STALE_SQL` re-sorts them to the head
of the queue next hour, and the identical run repeats forever. Fixed by *neutralising*
(strip the deaths, keep the check, exit 1) rather than discarding.

**One route remains, and neutralise cannot reach it.** `rate-limited` and `transient` are
indeterminate by design and leave the row completely untouched. A repo that permanently
returns one of them — a middlebox answering 429 for one path, say — sits at the head of the
queue forever. Worse, `rate-limited` *breaks the loop*, so with such a repo at the head:
`attempted = 1, okCount = 0` → breaker → the whole corpus freezes. Verified by the reviewer
across 5 sweeps: 0 of 50 rows ever stamped.

## Item A — per-row indeterminate attempt counter (schema v2 → v3)

### Design

- New column `repos.check_attempts INTEGER NOT NULL DEFAULT 0` — consecutive indeterminate
  results for this row.
- `StaleRepo` and `RepoStateForPatch` gain `check_attempts`; `selectStaleRepos` selects it.
  The counter is read from the row and written back as an absolute value, so `patchFor`
  stays pure (no `col = col + 1` SQL, which the sparse-patch model cannot express).
- `patchFor`:
  - determinate (`ok`, `not-found`, `blocked`, `forbidden`) → also writes `check_attempts: 0`.
  - indeterminate (`rate-limited`, `transient`) → returns `{ check_attempts: n + 1 }`, and
    **additionally** `stats_checked_at: nowIso` once `n + 1 >= MAX_INDETERMINATE_ATTEMPTS`.
    Below the threshold it must NOT stamp: prompt retry is the point, and an outage should
    read as a gap in history, not a flat line.
- `MAX_INDETERMINATE_ATTEMPTS = 3`.
- Run loop: `rate-limited` still breaks (quota is global), but must record that row's patch
  before breaking. Today it `break`s with nothing collected — that is why the freeze bites.

### Consequence to check

A permanently-throttled repo at the head wedges for 3 runs, then is stamped and demoted to
the back; thereafter it costs one slice slot per sweep cycle instead of freezing the corpus.

### Known interaction to review

`neutraliseDeath` rebuilds a death-carrying patch as `{ stats_checked_at }` only, which
would discard a `check_attempts: 0` reset on a `not-found`/`blocked` row during a tripped
run. Believed acceptable (a run we did not trust should not reset the counter either), but
it is an interaction, not an intention — say if it is wrong.

### Migration

Follow `migrate-history.ts` exactly (v1→v2 precedent): additive, idempotent, whole thing in
`tx()` so DDL + `user_version` bump are atomic; `already-current` on re-run; throws on any
unexpected version. New `src/migrate-attempts.ts`, `npm run migrate:attempts`.

⚠ `openDb` asserts `user_version` **exactly**, and `discover` re-opens the DB inside
`runOnce` every ~15 min while `main()`'s `--timer` loop ignores the return code. Migrating
under running code is an infinite silent failure loop: `list-units --failed` stays empty,
the unit stays `active`, discovery is just dead. **Cutover must stop `discover` AND the
refresh timer first.** Needs a runbook section in `deploy/`.

## Item B — cumulative death-rate guard

### Problem

The per-run lethal guard (`lethal >= 10 && lethal > attempted * 0.1`) is blind to a slow
drip. Against a 395-row slice the threshold is 39.5, so 39 deaths/hour never trips it —
~277/day, and total erasure of a 9,466-repo corpus in about five weeks, exit 0 every run.

### Design

Add a rolling-window check alongside the per-run one. Deaths are already timestamped, so no
new column: `SELECT count(*) FROM repos WHERE gone_at >= <cutoff>` via `ISO_OFFSET_SQL`
(NOT `datetime()` — it emits `"2026-08-12 10:00:00"`, and `'T'` sorts after `' '`, so ISO
values compare wrong; this trap is already documented in `db.ts`).

Guard: if `recentDeaths + thisRunDeaths > CUMULATIVE_MAX_RATE * trackedTotal`, neutralise
this run's deaths and exit 1 — reusing the mechanism Item A's sibling already built.

### ⚠ Calibration is the hard part, and real data constrains it

Measured on the appliance today:

```
corpus 9,466   gone_at 0   missing_since 106
missing_since by day: 2026-08-03: 17, 2026-08-04: 9, 2026-08-19: 80
1% = 95    2% = 189    5% = 473
```

The 80 rows dated today are the resumed sweep finding 404s across a corpus nothing had
checked for 15 days. Extrapolating the partial sweep (~80 found in ~6,300 checked), expect
**roughly 120 legitimate deaths to confirm within ~24h** — about 1.3% of the corpus, in one
day, entirely correctly. A 1%/24h guard would block them and stop the publish.

Proposal, to be attacked: **7-day window, 5% of tracked corpus (~473)**. Steady-state deaths
are a trickle; the one-time outage backlog (~120–250 spread over a few days) stays well
under; the reviewer's 277/day erasure crosses 473 inside two days. Alternatives worth
considering: two windows (24h loose + 7d tight), an absolute floor like the per-run guard's
`MIN_LETHAL_COUNT`, or making it a loud warning rather than a refusal.

### Second-order concern

Refusing to write deaths does not stop the *cause*. If the guard trips every hour for a
week, deaths never land and the catalog silently keeps publishing repos that are genuinely
dead. Is a permanent refusal the right failure mode, or should it escalate/expire?

## Non-goals

Not touching: `stats_forbidden_at` (rejected — schema churn for a metric), the `sweepScratch`
liveness check, or the disagreeing shrink guards between the CSV and SQLite artifacts.

## Definition of done

- Both items implemented, `npm test` and `npm run typecheck` green.
- Every new behaviour has a test that has been shown to go red on a mutation of the code it
  covers — including at both threshold boundaries.
- The multi-run harness `sweepRepeatedly` (in `refresh-stats.test.ts`) covers the
  permanently-throttled-repo-at-the-head case and shows it no longer freezes the corpus.
- Migration is idempotent, atomic, and has a written cutover runbook with rollback.
- Deployed to the appliance and verified on a real run.

---

# GATE 1 REVISIONS (3 lenses: correctness, migration-safety, calibration)

Every change below is a finding I accepted. Rejections are listed at the end.

## Item A — REDESIGNED: demote by ordering, never by stamping

**Rejected from v1:** stamping `stats_checked_at` at attempt 3. It marks rows as read that
were never read. Measured consequence of a 6h appliance outage: 790 rows (8.3% of corpus)
claiming a check that never happened, `coverage_checked` staying near 100% — i.e. the exact
15-day-invisible-failure shape, reinstated by the fix meant to prevent it.

**Adopted:** demote by sort key. `check_attempts` never lies about having been read.
```sql
ORDER BY check_attempts >= :max, stats_checked_at IS NOT NULL, stats_checked_at, id
```
`stats_checked_at` stays NULL, so coverage still collapses correctly during an outage, and
`MAX_INDETERMINATE_ATTEMPTS` becomes purely a "how long may one bad row block the head" knob.

**A-1 (correctness, blocking) — the summary must not go blind.** `errors++` currently lives in
the `patch === null` branch. Item A makes `transient` return a patch, so that branch stops
firing: a sustained outage would report `errors: 0`, `updated: 30`, coverage rising.
- `errors` keys off `result.kind` being indeterminate, NOT off `patch === null`.
- counter-only writes do not count toward `updated`; new summary field `attempts_recorded`.
- summary-contract test gains `attempts_recorded`.

**Item A depends on `abort === "auth-failed"` only.** With the old breaker-aborts behaviour the
counter was computed and discarded, re-incrementing from 0 forever. Anyone reverting that makes
Item A inert with no test failing. **Pin it:** a test asserting `apply` IS called on a run whose
only result is `rate-limited`.

**Adopted refinement:** break on the SECOND `rate-limited` of a run, not the first. Genuine quota
exhaustion produces one on every subsequent row; a per-repo middlebox produces one and then the
next row succeeds. Costs one extra request during a real throttle; removes the chronic repo's
per-cycle dead run and turns the 3-run wedge into ~0.

**Documentation corrections while in these files:**
- The counter means "indeterminate results since the last **trusted** determinate one" —
  `neutraliseDeath` strips `check_attempts: 0` resets off `not-found`/`blocked` patches, so it
  drifts upward. Safe direction (stamping sooner is never a death), bounded by event length.
- `patchFor`'s existing comment claiming an outage "reads as a gap in history" is FALSE today:
  an unchanged value simply widens `last_seen_at` straight across the outage. History cannot
  evidence an outage at all. Correct the comment.
- Counting "consecutive indeterminate results" is right; "runs selected but not stamped" would
  be a defect, because `rate-limited` breaks the loop and the whole untouched tail would be
  stamped after 3 truncated runs without ever having been asked.
- One refresher at a time: the counter is a read-modify-write spanning minutes, so a manual
  `refresh:stats` racing the timer clobbers it. State it in the runbook.

## Item B — REDESIGNED: two tiers, and CAP rather than refuse

**Rejected from v1:** single 5%/7d line, refuse-all. It leaves a permanent 67.6 deaths/day gap
at exit 0 (~19% of corpus in 30 days, every run green), and once tripped it fires on runs that
decide nothing, for up to 7 days.

**Adopted (calibration + correctness C-1):**
```ts
const CUMULATIVE_WINDOW       = "-7 days"
const CUMULATIVE_WARN_RATE    = 0.02   // write everything, flag it, exit 1
const CUMULATIVE_WARN_FLOOR   = 150
const CUMULATIVE_REFUSE_RATE  = 0.05   // cap: write up to budget, neutralise the excess
const CUMULATIVE_REFUSE_FLOOR = 400
```
- **Cap, don't refuse.** Write up to `budget - recentDeaths` deaths ordered by `id`, neutralise
  only the excess. Legitimate deaths land at a bounded rate; a runaway is throttled to exactly
  the budget (same outcome refusal gives); the catalog stops publishing repos known dead; and
  the zero-death trip disappears by construction.
- **Only arm when `thisRunDeaths > 0`.** Report an exhausted budget on quiet runs as its own
  boolean `death_budget_exhausted`, never as a fake refusal.
- **`gone_at`-only on both sides.** v1 summed `lethal` (gone ∨ missing) against a window query
  counting `gone_at` — apples and oranges, roughly 2x strictness.
- **Freeze the denominator** at `count(*) FROM repos` (all rows). `trackedTotal` excludes the
  dead, so the budget shrinks as the numerator grows — measured 50 → 30 as 400 deaths landed.
- Known under-read, stated not fixed: a repo that dies, resurrects and dies again counts once,
  so a flapping middlebox under-registers. `ISO_OFFSET_SQL` is load-bearing (verified: a death
  6h outside the window counts as 1 under `datetime()`, 0 under `ISO_OFFSET_SQL`).

## Migration — three blocking defects found, one in EXISTING code

**M-1. `migrate-history.ts:46` execs `PRAGMA user_version = ${SCHEMA_VERSION}` — a variable.**
The moment `SCHEMA_VERSION` becomes 3, running it on a v1 store stamps it **v3 without
`check_attempts`**, `openDb` accepts it, and `migrate-attempts` reports `already-current`.
`refresh:stats` then dies hourly on `no such column`. Reachable via the documented rollback in
`deploy/STATS-REFRESH-CUTOVER.md`. **Fix: every migration pins its own FROM/TO literals and
asserts its post-condition (column/table present), not just the version.**

**M-2. `REPOS_SCHEMA` hardcodes `PRAGMA user_version = 2` and lacks the column** — bumping
`SCHEMA_VERSION` alone breaks fresh bootstrap and every test fixture. Update in the same change;
`migrate-history.test.ts`'s v1 rewind must also drop `check_attempts`.

**M-3. `openDb`'s remediation message names `migrate:history`** — i.e. the command that corrupts
(M-1). Must name the right migration for the version found.

**M-4. `discover-repos.ts:299` discards `runOnce`'s exit code under `--timer`.** This is the
mechanism of the 10-day silent outage. Ship with this change: on an `openDb` failure, exit the
loop non-zero so systemd marks the unit failed.

**Rollback (adopted, replaces snapshot-restore as primary):** `ALTER TABLE repos DROP COLUMN
check_attempts; PRAGMA user_version = 2;` — measured 15ms, zero data loss, old code opens the
result cleanly. Requires SQLite >= 3.35 (verify on the box) and no index on the column, so
**do not index `check_attempts`** — fold it into the ORDER BY.

Verified non-issues: `ALTER TABLE ADD COLUMN` is metadata-only (3.3ms on 9,466 rows, no rewrite);
`tx()` atomicity holds; a missing column fails loudly (`applyUpdates` throws inside `tx()`);
`GITHUB_OWNED` is type-guarded so omitting the column is a compile error; `export-sqlite`'s
`countPrevious` deliberately avoids `openDb` so the shrink guard survives the bump — do not
"fix" it.

## Operations (Julien's decisions)

- **Alerting: durable local state.** `OnFailure=` on the refresh unit appending to
  `~/x-monitor-alerts.log` + high-priority journal. A `oneshot`'s `failed` state is cleared by
  the next success, so exit 1 alone leaves no trace of an intermittent trip.
- **Backlog: one-time supervised catch-up.** ~146 deaths confirm in id-order clumps; global
  density 1.5% but a slice needs only 40 to hit the per-run 10% guard (6.6x enrichment, and
  death correlates with age which correlates with id). Run the catch-up under a temporarily
  raised threshold, supervised, BEFORE the permanent thresholds land.

## Rejected

- **Chained `migrate:schema` runner** (migration C-1): better long-term, but pinning literals +
  post-condition asserts closes M-1/M-3 with far less churn to a live appliance. Noted as follow-up.
- **`stats_forbidden_at`** column: unchanged from v1, still not worth schema churn for a metric.
- **Indexing `check_attempts`**: would break the 15ms down-migration for no measurable gain.

## Open, for gate 2

- Does `check_attempts` belong in `GITHUB_OWNED`? That list is documented as a security boundary
  and this is refresher bookkeeping. Works, muddies the invariant.
- How do `lethal_refused`, the cap, and `stopped_reason` compose when several guards fire?
  Calibration proposes replacing the overloaded `stopped_reason` with `guards: string[]`.
- DoD gap: `sweepRepeatedly` asserts "eventually stamped", which Item A satisfies by design; and
  its 1h runs cannot reach Item B's 7-day window. Needs `hoursPerRun` and a read-freshness assert.

---

# Implementation plan — `check_attempts` (v3) + cumulative death budget

Reviewed spec: `spec-attempts-and-cumulative.md` (v1 + GATE 1 REVISIONS). Read that first;
this plan does not restate the rationale, only the work.

Decisions taken on the three items gate 1 left open:

- **`check_attempts` does NOT join `GITHUB_OWNED`.** That list is documented as a security
  boundary (LLM-owned columns unreachable even if a caller smuggles keys past the type). A new
  `REFRESHER_OWNED = ["check_attempts"]` sits beside it and `StatsPatch` becomes a `Pick` over
  the union. Keeps the boundary meaningful and still compile-checked.
- **`stopped_reason` keeps its meaning (why *fetching* stopped); write-guards move to
  `guards: string[]`.** `lethal_refused` is deleted. With four possible firings and one nullable
  string an operator cannot distinguish deadline-then-lethal from plain deadline; `guards` is
  the whole triage (`guards != []`).
- **`sweepRepeatedly` gains `hoursPerRun` and a read-freshness assertion.** "Eventually stamped"
  is satisfied by Item A by design; without a stars-advanced check the harness cannot tell a
  healthy corpus from a permanently unread one.

## Ordering constraint

Steps 1–3 are one deployment unit: `selectStaleRepos`/`applyUpdates` hard-depend on the column
and old code rejects a v3 store. Code ships first, then the migration, with `discover` down
across both. Step 0 is independent and should land first because it is a live latent bug.

---

## Step 0 — Fix the existing migration hazard (independent, do first)

**Files:** `src/migrate-history.ts`, `src/db.ts`, `src/tests/migrate-history.test.ts`

1. `migrate-history.ts:46` — replace `PRAGMA user_version = ${SCHEMA_VERSION}` with a pinned
   literal `TO_VERSION = 2`.
2. Add a post-condition assert inside `tx()`: after the DDL, verify `repo_stats_history` exists;
   throw (rolling back) if not.
3. `db.ts` — the remediation message must name the migration matching the version found, not a
   hardcoded `migrate:history`.

**Tests (must go red before the fix):**
- `migrate-history` on a v1 store, with `SCHEMA_VERSION` stubbed to 3, leaves `user_version` at
  **2**, not 3. Today it stamps 3 and reports success.
- `openDb`'s error names the correct command for a v2 store under `SCHEMA_VERSION = 3`.

---

## Step 1 — `check_attempts` plumbing (no behaviour change yet)

**Files:** `src/schema-sql.ts`, `src/stats-patch.ts`, `src/stats-repo.ts`

1. `schema-sql.ts`: add `check_attempts INTEGER NOT NULL DEFAULT 0` to `REPOS_SCHEMA`, bump its
   inline `PRAGMA user_version` to 3, bump `SCHEMA_VERSION` in `db.ts` to 3.
2. `stats-patch.ts`: add `REFRESHER_OWNED`; widen `StatsPatch`; `RepoStateForPatch` gains
   `check_attempts`.
3. `stats-repo.ts`: `StaleRepo` gains `check_attempts`; `SELECT_STALE_SQL` selects it and its
   ORDER BY becomes:
   ```sql
   ORDER BY check_attempts >= ?, stats_checked_at IS NOT NULL, stats_checked_at, id
   ```
   **No index** — an index blocks the 15 ms `DROP COLUMN` rollback for no measurable gain.
4. `migrate-history.test.ts`'s v1 rewind must also drop `check_attempts`.

**Tests:** demoted rows sort last even when never checked; ordering is otherwise unchanged;
`applyUpdates` writes the column.

---

## Step 2 — Behaviour: counting and demotion

**Files:** `src/stats-patch.ts`, `src/refresh-stats.ts`

1. `patchFor`: determinate outcomes (`ok`/`not-found`/`blocked`/`forbidden`) also write
   `check_attempts: 0`. Indeterminate (`rate-limited`/`transient`) return
   `{ check_attempts: n + 1 }` — **and never `stats_checked_at`**. Demotion is by ordering only.
2. Correct `patchFor`'s stale comment: an outage does *not* read as a gap in history (an
   unchanged value widens `last_seen_at` straight across it).
3. `refresh-stats.ts`:
   - `errors++` keys off `result.kind` being indeterminate, **not** `patch === null`.
   - counter-only writes are excluded from `updated`; new summary field `attempts_recorded`.
   - `rate-limited` breaks on the **second** occurrence in a run, not the first; the first still
     records its patch and continues.
   - `MAX_INDETERMINATE_ATTEMPTS = 3`.

**Tests (each shown red on a mutation):**
- A sustained total outage still reports `errors` equal to the slice size and coverage falling —
  the A-1 regression, and the single most important test in this change.
- A run whose only result is `rate-limited` still calls `apply` (pins Item A's dependency on
  `abort === "auth-failed"` alone — without it the counter is computed and discarded forever).
- One `rate-limited` mid-slice does not stop the run; two do.
- A determinate result resets the counter; a neutralised death does not (documented drift).
- No row is double-incremented in a run; a row never reached is not incremented.
- `sweepRepeatedly`: a permanently-throttled repo at the head no longer freezes the corpus, and
  every other row's stars advance (read-freshness, not just stamping).

---

## Step 3 — Migration + rollback

**Files:** `src/migrate-attempts.ts` (new), `package.json`, `src/tests/migrate-attempts.test.ts`

Modelled on `migrate-history.ts` *after* step 0, so it inherits the pinned literals and the
post-condition assert. `FROM_VERSION = 2`, `TO_VERSION = 3`. `--down` performs
`ALTER TABLE repos DROP COLUMN check_attempts; PRAGMA user_version = 2` in one `tx()`.

**Tests:** migrates a v2 fixture and returns `already-current` on re-run; refuses any other
version and writes nothing; asserts the column exists post-condition; `--down` restores a store
that `SCHEMA_VERSION = 2` code opens cleanly with row count unchanged; a store that already has
the column but is still at v2 is repaired rather than throwing `duplicate column`.

---

## Step 4 — Cumulative death budget

**Files:** `src/refresh-stats.ts`, `src/stats-repo.ts`

1. `stats-repo.ts`: `countRecentDeaths(db, nowIso, window)` — `WHERE gone_at >= ISO_OFFSET_SQL`.
   Never `datetime()` (verified: a death 6h outside the window counts 1 vs 0).
2. `refresh-stats.ts`:
   ```ts
   const CUMULATIVE_WINDOW       = "-7 days"
   const CUMULATIVE_WARN_RATE    = 0.02
   const CUMULATIVE_WARN_FLOOR   = 150
   const CUMULATIVE_REFUSE_RATE  = 0.05
   const CUMULATIVE_REFUSE_FLOOR = 400
   ```
   - Denominator is **frozen** at `count(*) FROM repos` (all rows, dead included), so the budget
     does not shrink as deaths land.
   - `thisRunDeaths` counts rows whose patch sets **`gone_at`** only — matching the window query.
     (The per-run lethal guard keeps its wider `gone_at ∨ missing_since` count; they are
     different questions and must not be summed.)
   - Guard arms only when `thisRunDeaths > 0`. Budget exhaustion on a quiet run is reported as
     `death_budget_exhausted`, never as a refusal.
   - **Cap, don't refuse:** write up to `budget - recentDeaths` deaths ordered by `id`;
     neutralise the excess. Exit 1 when anything was capped.
3. Summary gains `deaths_7d`, `deaths_written`, `death_budget`, `death_budget_exhausted`;
   `guards: string[]` replaces `lethal_refused`.

**Tests:** warn tier writes everything and flags; refuse tier writes exactly the remaining budget
and neutralises the rest; a quiet run with an exhausted budget does **not** trip; both floors
hold at their boundaries; the denominator does not move as deaths land.

---

## Step 5 — Alerting (Julien's choice: durable local state)

**Files:** `deploy/systemd/x-monitor-alert@.service` (new),
`deploy/systemd/x-monitor-refresh.service`, `deploy/README.md`

`OnFailure=x-monitor-alert@%n.service`; the alert unit appends a timestamped line to
`~/x-monitor-alerts.log` and logs at `err` priority. Rationale: a `oneshot`'s `failed` state is
cleared by the next success, so exit 1 alone leaves no trace of an intermittent trip.

**Also in scope (gate 1 M-4):** `discover-repos.ts` must exit the `--timer` loop non-zero on an
`openDb` failure. This is the mechanism of the 10-day silent outage and the only alarm channel
the appliance has.

---

## Step 6 — Supervised backlog catch-up (before the permanent thresholds arm)

~146 legitimate deaths confirm in id-order clumps; a slice needs only 40 to hit the per-run 10%
guard (6.6× enrichment, and death correlates with age which correlates with id). Run the
catch-up supervised with a temporarily raised `MAX_LETHAL_RATE`, report what actually died, then
arm the permanent thresholds against a quiet corpus.

---

## Step 7 — Cutover

Follow the runbook from gate 1's migration lens verbatim: preflight (SQLite ≥ 3.35 for the
`DROP COLUMN` rollback), stop `discover` first (the only silent consumer), stop the refresh timer
**and** any in-flight oneshot, publish stand-down if the window reaches 10:00 ET, non-rotating
`pre-attempts-*` snapshot via `VACUUM INTO` copied off-box, ship code, migrate, verify the
**post-condition** (column present, all zeroes, row count unchanged) not just the version,
restart discover and watch one full cycle, hand-run refresh dry then real, re-arm in reverse.

⚠ Deployment is `scp` of the **working tree**, not a commit. Commit first (Julien has asked for
this anyway) so what runs the appliance is a recorded revision.

⚠ One refresher at a time: the counter is a read-modify-write spanning minutes, so a manual
`refresh:stats` racing the timer clobbers it.

## Definition of done

- `npm test` + `npm run typecheck` green; every new behaviour has a test **shown red** on a
  mutation of the code it covers, including both threshold boundaries of each guard.
- `sweepRepeatedly` covers the throttled-repo case with `hoursPerRun` and asserts read-freshness,
  not only stamping.
- Migration idempotent, atomic, post-condition asserted, `--down` verified to restore a
  v2-openable store.
- Deployed, migrated, and verified on a real run with `max(check_attempts) <= 3`.

---

# GATE 2 REVISIONS — calibration lens (correctness + migration still pending)

## Accepted, blocking

**Constants retuned.** Under capping the refuse tier is an *entitlement*, not a tripwire —
capping and refusing have identical long-run throughput (budget per window); capping only
smooths it. So 5% grants 473 deaths/wk forever = 21.4% of corpus in 30 days, against a
plausible true rate of 1.8-18/wk. Tightening now costs almost nothing because capping meters
rather than blocks: a legitimate 300-death event still lands fully, just 3 days later.
```ts
const MAX_INDETERMINATE_ATTEMPTS = 6     // was 3; free now that rate-limited breaks on the SECOND
const CUMULATIVE_WARN_RATE       = 0.02  // retune after 3 clean weeks of deaths_7d
const CUMULATIVE_WARN_FLOOR      = 150
const CUMULATIVE_REFUSE_RATE     = 0.03  // was 0.05 — 12.9%/30d instead of 21.4%
const CUMULATIVE_REFUSE_FLOOR    = 200   // was 400, which handed a 4,000-repo corpus a 10%/wk budget
```

**Denominator (reverses my gate-1 decision to freeze it).** Freezing at `count(*)` makes the
budget loosen in proportion to how badly it is already failing: under a capped runaway the +10%
drift point arrives in 3.3 weeks, and at half-erasure the guard protects survivors at 6% of
their population while claiming 3%. Freezing also converts erasure from self-decelerating
exponential to linear. Correct fix keeps deaths counted on BOTH sides inside the window:
```sql
SELECT count(*) FROM repos WHERE gone_at IS NULL OR gone_at >= <cutoff>
```

**Thresholds must be env-overridable, and echoed.** Step 6 is unimplementable as written — the
constants are `const`, so a "temporarily raised threshold" means two scp-of-working-tree cycles
on a live appliance. Read all thresholds from env with the constants as defaults, and emit the
armed values as `thresholds: {...}` in the summary, or a journal line from the catch-up window
is indistinguishable from a normal one and the whole exercise is unauditable afterwards.

**Cap ordering: `ORDER BY missing_since ASC, id ASC`, not `id`.** Under chronic saturation `id`
alone is a fixed priority, not a queue: the low-id cohort wins the budget every run and high-id
repos never get written no matter how long confirmed. Ordering by `missing_since` drains.

**An un-death procedure must exist before step 6 runs.** Migration rollback is specified to the
millisecond; rollback for wrongly-written `gone_at` — the exact failure step 6 raises the odds
of — was absent:
```sql
UPDATE repos SET gone_at = NULL, missing_since = NULL WHERE gone_at >= '<catchup-start-iso>';
```
Safe: `patchFor`'s `ok` branch already produces exactly this state on resurrection.

## Accepted, non-blocking

- **Summary field names** (all three death counters currently overlap and none self-describe):
  `deaths_decided` / `deaths_written` / `deaths_capped` / `lethal_rows`; `death_budget` +
  `death_budget_remaining` + `death_budget_warn`; add `ok` and `tracked_total` (the breaker's
  own operands appear nowhere today); split `errors` into `rate_limited` / `transient`
  ("GitHub throttled us" vs "the uplink is down" is the entire triage); split
  `attempts_recorded` / `demoted`; add `exit_code`. Pin the `guards` tokens:
  `"breaker" | "lethal-rate" | "cumulative-warn" | "cumulative-cap"`.
- **Alert log** should include the last summary line so `sort | uniq -c` is itself triage.
- **Warn tier will probably fire in week one** on the backlog (146-200 vs a 189 warn line). That
  is correct behaviour but trains the operator that alerts are noise in the first week alerting
  exists — so step 6's override must cover the cumulative tiers, not only `MAX_LETHAL_RATE`.
- **K=6 traced against a 12h total outage:** 4 cohorts, 1,580 rows (16.7%) demoted, coverage
  truthful throughout. Recovery is priority-inverted but bounded (~56h worst-case staleness vs a
  24h target) and self-neutralises entirely for outages >72h.

## Step 6 — concrete, via env override

```bash
STATS_MAX_LETHAL_RATE=0.35          # 138 of a 395 slice: absorbs the 6.6x id-clump, still catches a true mass event
STATS_CUMULATIVE_WARN_FLOOR=400     # backlog is 146-200; do not warn on the thing we are deliberately doing
STATS_CUMULATIVE_REFUSE_FLOOR=600   # 3x the upper backlog estimate; still stops a genuine runaway
```
Duration **3 sweeps / 72h** — the backlog confirms within 48h (24h grace + one 24h sweep), and
the third sweep is what proves the rate fell back.

**Acceptance test — the one query that distinguishes "working" from "quietly erasing".** Real
death is heavily skewed to low-star/old repos; a middlebox or token fault kills uniformly:
```sql
SELECT CASE WHEN stars>=1000 THEN 'a_1000+' WHEN stars>=100 THEN 'b_100+'
            WHEN stars>=10 THEN 'c_10+' ELSE 'd_lt10' END AS bucket,
       count(*) FILTER (WHERE gone_at IS NOT NULL) AS dead, count(*) AS total,
       round(100.0*count(*) FILTER (WHERE gone_at IS NOT NULL)/count(*),2) AS pct
FROM repos GROUP BY 1 ORDER BY 1;
```
Accept only if `pct` for `a_1000+` is **< 1/3** of `d_lt10`. Otherwise stop and run the un-death
statement. Also hand-verify the ten highest-star confirmed deaths with curl — a 5,000-star repo
in `gone_at` is essentially never a real deletion, and it is the cheapest check available.

## Open from this lane

- How the cap composes with a simultaneously-tripped per-run lethal guard — both can fire during
  the backlog, and the plan does not say which runs first.
- Nothing enforces "one refresher at a time"; a `flock` in `refresh:stats` is ~5 lines.
- No retune checkpoint for `CUMULATIVE_WARN_RATE` once real steady-state data exists.

---

# GATE 2 REVISIONS — correctness lens: ITEM A REDESIGNED (third time)

## The finding: ordering-demotion is an absorbing state

Proved against real SQLite with the real `SELECT_STALE_SQL`/`applyUpdates`/`runRefresh`:
- a chronic repo is asked in runs 0,1,2 and **never again** (demoted rows are selected only once
  the healthy pool falls below the slice size — at 9,466 rows and a 395 slice, never);
- a 3-hour outage permanently orphans a whole slice, **cumulatively**: four such outages leave
  40% of the corpus permanently unread;
- recovery reinstates the original wedge **silently** — the first slice to recover resets to
  `check_attempts = 0`, entering the privileged partition, where it out-sorts the still-demoted
  remainder forever. 25 clean sweeps asked the same 100 of 300 rows, exit 0 every time.

Uniform demotion (the case I feared) is the *safe* one — constant sort key, ordering falls
through. Partial demotion is what kills.

## Adopted: one column, no threshold, no partition, no counter

```sql
-- new column: last_attempt_at TEXT, written on every INDETERMINATE result
ORDER BY COALESCE(stats_checked_at, last_attempt_at), id
```
- NULLs sort first in SQLite, so never-touched rows still lead.
- A row we just tried sorts by *when we tried it* and rejoins the rotation at the back — it
  cannot be orphaned, because nothing partitions it away.
- `stats_checked_at` still means "we READ this", so coverage stays truthful (the calibration
  lens's constraint) while selection gets a recency signal that expires (the correctness lens's
  constraint).
- Self-healing with **no threshold at all**: `MAX_INDETERMINATE_ATTEMPTS`, the `>=` partition and
  the ratchet all disappear.

**Further simplification: drop `check_attempts` entirely.** Its only remaining role was a
chronic-repo signal, and that is now derivable without a counter — a row whose most recent touch
was a failure is exactly `last_attempt_at > COALESCE(stats_checked_at, '')`, and the *duration*
of the failure (the gap between the two) is more useful than a count of runs. So Item A is now
ONE column, ONE ORDER BY change, and no constants. Same migration cost, same `--down` rollback.

`REFRESHER_OWNED` still applies (to `last_attempt_at`), so `GITHUB_OWNED` stays a boundary.

## Other accepted findings

- **A-2, the `errors` refactor has two hazards.** `rate-limited`'s existing `errors++` must
  **move** out of the break branch, not be duplicated, or every such row is counted twice. And
  after the change `patchFor` returns `null` only for `auth-failed`, which never reaches it — so
  `if (patch === null) errors++` becomes dead code that still looks live, and any future
  `StatsResult` kind falls through into the indeterminate tail silently. Require an exhaustive
  `switch` with a `never` check in `patchFor`, and state the kind → counter mapping explicitly
  including `auth-failed`.
- **A-3, cap vs neutralise ordering must be stated.** Both guards can fire in one run. If
  `thisRunDeaths` is computed pre-neutralisation the summary reports deaths written when zero
  were, and charges the budget for deaths that never landed — suppressing the next run's
  legitimate ones. Compute it POST-neutralisation; add a test where both fire.
- **B-2/A5 (both lenses agree):** cap ordering is `missing_since ASC, id ASC`, not `id`.
- **B-3:** `updated` must not be derived by subtracting `attempts_recorded` from
  `applied.rowsUpdated` — `rowsUpdated` counts real `changes`, and a patch for a vanished id is a
  silent `changes: 0`, so the subtraction can under-report or go negative.
- **B-5:** steps 1-2's intermediate state breaks 6 tests and 3 type errors, listed in the review.
  Notably `migrate-history.test.ts` needs more than a fixture tweak: with `TO_VERSION` pinned at 2
  and `SCHEMA_VERSION` at 3, that migration's output is a v2 store `openDb` now rejects.
- **B-6:** `discover-repos.ts`'s discarded exit code moves OUT of step 5 and joins step 0 as a
  standalone fix — it is the mechanism of the 10-day outage and is independent of alerting.

## DoD corrections (the old criteria certified the defect)

- `max(check_attempts) <= 3` is satisfied **by** the absorbing-state bug (a correctly retried row
  would read 4). Replaced by: **no row's `stats_checked_at` is older than one sweep cycle**, and
  `COALESCE(stats_checked_at, last_attempt_at)` has no row older than one cycle.
- `sweepRepeatedly`'s read-freshness assert must be "after the fault clears, EVERY row is
  eventually read" — "every *other* row's stars advance" excludes precisely the orphans.
- The coverage half of step 2's "most important test" is vacuous under this design (it never
  stamps under any mutation). Keep it as a design guard, do not count it as coverage.

## Still open

- Step 6 (backlog catch-up) vs step 4 (which builds the thresholds): as listed, the backlog's
  ~146 deaths land inside the window against a 150 warn floor — one repo's margin. Sequence step
  6 first, or clear the window for the catch-up.
- `guards: string[]` membership, ordering, and whether the warn tier is a member.
