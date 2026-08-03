# Stats Refresh + History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.
> **Executed via the Workflow tool (anvil step 4). Deployment is NOT part of this plan.**

**Goal:** An hourly job on LilBeast that refreshes every tracked repo's GitHub stats about once a day and records a graphable history of changes.

**Architecture:** Schema v2 adds `repo_stats_history` storing validity intervals. An hourly CLI selects the staleest slice, fetches sequentially **outside any transaction**, then applies every update and history row in one short `BEGIN IMMEDIATE`.

**Tech Stack:** TypeScript (ESM, `tsx`), vitest, `node:sqlite` via `src/db.ts`, GitHub REST v3, systemd --user timer.

## Global Constraints

Every task's requirements implicitly include this section.

- 1 tab = 4 spaces. Tests in `src/tests/**/*.test.ts`. `npx vitest run` and `npx tsc --noEmit` clean after every task.
- **All timestamps UTC ISO-8601** via `toISOString()`. Never `toLocaleString()`, never `datetime('now','localtime')` — the box is America/Toronto and the ≥24h gone-confirmation arithmetic crosses the November fall-back hour.
- **ALL SQL date arithmetic goes through one helper.** Add to `src/db.ts`:

```typescript
/**
 * SQLite's datetime() emits "2026-07-27 12:00:00" — space separator, no milliseconds,
 * no Z — which does NOT string-compare correctly against toISOString() values. Measured:
 * a row 12h older than a datetime()-computed cutoff is excluded, because 'T' (0x54)
 * sorts after ' ' (0x20). strftime with this format round-trips exactly.
 */
export const ISO_OFFSET_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', ?, ?)"
```

  Every window comparison — Task 4's 7-day demotion and Task 5's 26-hour coverage — uses it. Never `datetime(?, ...)` against a stored timestamp.
- **There is deliberately no history seeding step.** The first confirmed observation always inserts a row, so every repo acquires an honest origin within one sweep. Seeding from `repos.stars` would stamp counts captured months ago at discovery with today's timestamp — for `re4/LibreCode` that means recording 1,040,442 stars *as of today* and then 80 a day later, a fabricated cliff in the table whose purpose is graphing.
- **THE transaction contains no I/O.** All HTTP happens before `tx()` opens. An agent that fetches inside `tx()` holds the write lock for the whole run; `discover`'s `insertRepos` then hits `SQLITE_BUSY` after 5s, throws, and its entire scrape plus LLM spend is discarded — every hour, with the unit still green.
- LLM-owned columns (`description`, `domain`, `subdomain`, `repo_type`, `platforms`, `targets`, `is_resource_list`) must never be written. Enforce with a typed patch, not prose.
- Do not change `CSV_COLUMNS` or the exported CSV. Its 13-column header is a public contract.
- Fixed names — do not invent alternatives: module `src/refresh-stats.ts`, script `refresh:stats`, table `repo_stats_history` exported as `HISTORY_TABLE`, migration `src/migrate-history.ts` / `migrate:history`, units `x-monitor-refresh.service`/`.timer`.
- Commit after each task. Do not push. Do not deploy. Do not touch the LilBeast box.

---

### Task 1: Schema v2 — history table and stricter `openDb`

**Files:** Modify `src/schema-sql.ts`, `src/db.ts`; Create `src/migrate-history.ts`; Modify `package.json`; Test `src/tests/migrate-history.test.ts`, `src/tests/db.test.ts`

**Produces:**
```typescript
export const HISTORY_TABLE = "repo_stats_history"
export const HISTORY_SCHEMA: string                       // src/schema-sql.ts
export interface HistoryRow { id: number; repo_id: number; first_seen_at: string; last_seen_at: string; stars: number | null; forks: number | null }
export function migrateHistory(db: DatabaseSync): "migrated" | "already-current"   // src/migrate-history.ts
```
`SCHEMA_VERSION` in `src/db.ts` becomes **2**.

- [ ] **Step 1: Write the failing tests**

```typescript
it("creates the history table and bumps user_version to 2", () => {
    const db = v1Db()                                  // schema v1, user_version = 1
    expect(migrateHistory(db)).toBe("migrated")
    expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 2 })
    expect(db.prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='${HISTORY_TABLE}'`).get()).toMatchObject({ c: 1 })
})

it("is a no-op when already at v2", () => {
    const db = v1Db(); migrateHistory(db)
    expect(migrateHistory(db)).toBe("already-current")
})

it("refuses a database at an unexpected version", () => {
    const db = v1Db(); db.exec("PRAGMA user_version = 7")
    expect(() => migrateHistory(db)).toThrow(/version 7/)
})

it("leaves the database untouched when the migration fails partway", () => {
    const db = v1Db()
    db.exec(`CREATE TABLE ${HISTORY_TABLE} (bogus INTEGER)`)   // forces the CREATE to fail
    expect(() => migrateHistory(db)).toThrow()
    // DDL and the user_version bump are both transactional, so it is all-or-nothing.
    expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 1 })
})

it("does not touch existing repo rows", () => {
    const db = v1Db(); seedRepos(db, 3)
    migrateHistory(db)
    expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 3 })
})
```

Add to `src/tests/db.test.ts`:

```typescript
it("distinguishes a database older than the code from one newer than the code", () => {
    // At 2am these need different remedies: run the migration vs redeploy.
    expect(() => openDbAtVersion(1)).toThrow(/migrate/i)
    expect(() => openDbAtVersion(99)).toThrow(/newer|redeploy/i)
})

it("enforces the history foreign key through openDb", () => {
    // NOT an assertion that PRAGMA foreign_keys === 1: node:sqlite enables FK
    // constraints by default, so that assertion passes with or without the pragma.
    // Assert a real violation instead. The explicit pragma stays in openDb so the
    // behaviour survives a future change to that default.
    const db = migratedDb()
    expect(() => db.prepare(`INSERT INTO ${HISTORY_TABLE} (repo_id, first_seen_at, last_seen_at, stars, forks) VALUES (999999, ?, ?, 1, 1)`).run(NOW, NOW))
        .toThrow(/FOREIGN KEY/i)
})
```

- [ ] **Step 2: Run and watch fail.**
- [ ] **Step 3: Implement.** `HISTORY_SCHEMA` is the spec §1 DDL verbatim (table + index). `migrateHistory` reads `user_version`: `2` → `"already-current"`; not `1` → throw naming the version; `1` → inside `tx()`, exec the DDL **and** `PRAGMA user_version = 2`. In `db.ts`: `SCHEMA_VERSION = 2`, add `PRAGMA foreign_keys = ON`, and split the version error into two branches (`version < SCHEMA_VERSION` → "run npm run migrate:history"; `version > SCHEMA_VERSION` → "database is newer than this code — redeploy").
- [ ] **Step 4: Write the CLI `main()`** — opens `DB_PATH` with a narrow `{ skipVersionCheck: true }` option added to `openDb`. Do **not** use `{ create: true }`: that also skips the existsSync guard, so a wrong working directory would silently create an empty database instead of failing. The file must still be required to exist. Then runs `migrateHistory`, prints one JSON line `{result, userVersion, repos, historyRows}`, exits non-zero on throw. Add `"migrate:history": "tsx src/migrate-history.ts"`.
- [ ] **Step 5: Run tests + typecheck. Commit** — `feat(db): schema v2 with repo_stats_history`

---

### Task 2: `fetchRepoStats` with discriminated failures

**Files:** Create `src/gh-stats.ts`; Test `src/tests/gh-stats.test.ts`

**Produces:**
```typescript
export interface RepoStats { fullName: string; stars: number; forks: number; language: string | null; pushedAt: string; archived: boolean }
export type StatsResult =
    | { kind: "ok"; stats: RepoStats; remaining: number }
    | { kind: "not-found"; remaining: number }
    | { kind: "rate-limited"; remaining: number }
    | { kind: "auth-failed" }
    | { kind: "transient"; status: number | null }
export async function fetchRepoStats(fullName: string, token: string | undefined, fetchImpl?: typeof fetch): Promise<StatsResult>
```

- [ ] **Step 1: Write the failing tests**

```typescript
const res = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers })

it("maps 200 to ok with the stats", async () => {
    const f = async () => res(200, { full_name: "a/b", stargazers_count: 80, forks_count: 4, language: "C#", pushed_at: "2026-08-01T00:00:00Z", archived: false }, { "x-ratelimit-remaining": "4999" })
    expect(await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).toMatchObject({ kind: "ok", stats: { stars: 80, forks: 4 } })
})

it("distinguishes 404 from 401 and 500", async () => {
    const at = async (s: number) => await fetchRepoStats("a/b", "t", (async () => res(s, {})) as unknown as typeof fetch)
    expect((await at(404)).kind).toBe("not-found")
    expect((await at(401)).kind).toBe("auth-failed")
    expect((await at(500)).kind).toBe("transient")
})

it("treats a 403 with no quota left as rate-limited, not as a dead repo", async () => {
    // Collapsing this into not-found would stamp gone_at on live repos during a rate-limit event.
    const f = async () => res(403, {}, { "x-ratelimit-remaining": "0" })
    expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("rate-limited")
})

it("maps a thrown network error to transient", async () => {
    expect((await fetchRepoStats("a/b", "t", (async () => { throw new Error("ECONNRESET") }) as unknown as typeof fetch)).kind).toBe("transient")
})
```

- [ ] **Step 2: Run, watch fail, implement.** Headers `Accept: application/vnd.github.v3+json`, `User-Agent: x-scraper-stats/1.0`, bearer token when present, `AbortSignal.timeout(15_000)`. Read `x-ratelimit-remaining`. Order the branches 401 → 403/429 → 404 → other-non-ok → ok.
- [ ] **Step 3: Run tests + typecheck. Commit** — `feat(gh): fetch repo stats with discriminated failure results`

---

### Task 3: Pure patch and history-interval logic

**Files:** Create `src/stats-patch.ts`; Test `src/tests/stats-patch.test.ts`

**Consumes** Task 2. **Produces:**
```typescript
export const GITHUB_OWNED = ["stars", "forks", "pushed_at", "archived", "language", "stats_checked_at", "missing_since", "gone_at"] as const
export type StatsPatch = Partial<Pick<RepoRow, typeof GITHUB_OWNED[number]>>
export interface RepoStateForPatch { id: number; missing_since: string | null; gone_at: string | null; language: string }
export function patchFor(row: RepoStateForPatch, result: StatsResult, nowIso: string): StatsPatch | null
export type HistoryAction = { kind: "insert"; stars: number; forks: number } | { kind: "touch"; id: number } | { kind: "none" }
// `id` on a touch action is `latest.id` — the history row's own primary key, NOT repo_id.
export function historyAction(latest: HistoryRow | null, stats: { stars: number; forks: number }): HistoryAction
```

- [ ] **Step 1: Write the failing tests**

```typescript
const NOW = "2026-08-03T12:00:00.000Z"
const ok = (stars = 80, forks = 4): StatsResult => ({ kind: "ok", remaining: 100, stats: { fullName: "a/b", stars, forks, language: "TS", pushedAt: "2026-08-01T00:00:00Z", archived: false } })

it("writes no timestamp on a transient failure so the row retries first next run", () => {
    expect(patchFor(row(), { kind: "transient", status: 500 }, NOW)).toBeNull()
    expect(patchFor(row(), { kind: "rate-limited", remaining: 0 }, NOW)).toBeNull()
    expect(patchFor(row(), { kind: "auth-failed" }, NOW)).toBeNull()
})

it("never includes an LLM-owned column", () => {
    expect(Object.keys(patchFor(row(), ok(), NOW)!)).not.toContain("description")
})

it("does not mark a repo gone on the first 404, only recording when it went missing", () => {
    const p = patchFor(row(), { kind: "not-found", remaining: 1 }, NOW)!
    expect(p.gone_at).toBeUndefined()
    expect(p.missing_since).toBe(NOW)
    // Stamped so the ≥24h window falls out of staleness ordering for free.
    expect(p.stats_checked_at).toBe(NOW)
})

it("does not mark a repo gone on a second 404 less than 24h later", () => {
    // A repo flipped private during an org migration must survive.
    const p = patchFor(row({ missing_since: "2026-08-03T00:00:00.000Z" }), { kind: "not-found", remaining: 1 }, NOW)!
    expect(p.gone_at).toBeUndefined()
})

it("marks a repo gone on a second 404 at least 24h later", () => {
    const p = patchFor(row({ missing_since: "2026-08-01T00:00:00.000Z" }), { kind: "not-found", remaining: 1 }, NOW)!
    expect(p.gone_at).toBe(NOW)
})

it("resurrects a wrongly-goned repo on a confirmed 200", () => {
    // Unreachable unless selection demotes rather than excludes goned rows.
    const p = patchFor(row({ missing_since: "x", gone_at: "y" }), ok(), NOW)!
    expect(p.gone_at).toBeNull()
    expect(p.missing_since).toBeNull()
})

it("never clears a language because the API returned null", () => {
    const r = ok(); (r as { stats: RepoStats }).stats.language = null
    expect(patchFor(row({ language: "Rust" }), r, NOW)!.language).toBeUndefined()
})

it("inserts the first history row, touches an unchanged one, inserts on change", () => {
    expect(historyAction(null, { stars: 80, forks: 4 })).toMatchObject({ kind: "insert" })
    expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 80, forks: 4 })).toMatchObject({ kind: "touch" })
    expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 81, forks: 4 })).toMatchObject({ kind: "insert" })
    expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 80, forks: 5 })).toMatchObject({ kind: "insert" })
})
```

- [ ] **Step 2: Run, watch fail, implement.** `patchFor` returns `null` for every non-200/non-404. For `ok`: set `stars`, `forks`, `pushed_at`, `archived` (`"true"`/`"false"`), `stats_checked_at`, clear `missing_since`/`gone_at` to `null`, and set `language` only when `stats.language` is non-null. For `not-found`: stamp `stats_checked_at`; set `missing_since` if absent; set `gone_at` only when `missing_since` is at least 24h before `nowIso`.
- [ ] **Step 3: Run tests + typecheck. Commit** — `feat(stats): pure patch and history interval logic`

---

### Task 4: Store access — selection and one I/O-free transaction

**Files:** Create `src/stats-repo.ts`; Test `src/tests/stats-repo.test.ts`

**Consumes** Tasks 1 and 3. **Produces:**
```typescript
export interface StaleRepo { id: number; repo_author: string; repo_name: string; missing_since: string | null; gone_at: string | null; language: string }
export function selectStaleRepos(db: DatabaseSync, limit: number, nowIso: string): StaleRepo[]
export function latestHistory(db: DatabaseSync, repoId: number): HistoryRow | null
export interface RepoUpdate { id: number; patch: StatsPatch; history: HistoryAction }
export function applyUpdates(db: DatabaseSync, updates: RepoUpdate[], nowIso: string): { rowsUpdated: number; historyInserted: number; historyTouched: number }
```

- [ ] **Step 1: Write the failing tests**

```typescript
it("selects never-checked rows before checked ones, oldest first", () => {
    const db = dbWith([{ id: 1, stats_checked_at: "2026-08-01T00:00:00.000Z" }, { id: 2, stats_checked_at: null }, { id: 3, stats_checked_at: "2026-07-01T00:00:00.000Z" }])
    expect(selectStaleRepos(db, 3, NOW).map((r) => r.id)).toEqual([2, 3, 1])
})

it("demotes goned repos to weekly rather than excluding them", () => {
    // Excluding them would make resurrection unreachable: no selection -> no 200 -> gone forever.
    const db = dbWith([
        { id: 1, gone_at: "2026-07-01T00:00:00.000Z", stats_checked_at: "2026-08-03T11:00:00.000Z" },  // checked an hour ago
        { id: 2, gone_at: "2026-07-01T00:00:00.000Z", stats_checked_at: "2026-07-20T00:00:00.000Z" },  // 14 days ago
    ])
    expect(selectStaleRepos(db, 10, NOW).map((r) => r.id)).toEqual([2])
})

it("selects a goned repo whose last check is just over the 7-day boundary", () => {
    // NOW is 2026-08-03T12:00Z, so the cutoff is 2026-07-27T12:00Z. This row is 12h
    // older than the cutoff. With SQLite's datetime() the comparison string is
    // "2026-07-27 12:00:00" and 'T' sorts after ' ', so this row is NOT selected and
    // the boundary silently slips by up to a day. The 14-day case above passes either
    // way — this is the test that pins ISO_OFFSET_SQL.
    const db = dbWith([{ id: 1, gone_at: "2026-07-01T00:00:00.000Z", stats_checked_at: "2026-07-27T00:00:00.000Z" }])
    expect(selectStaleRepos(db, 10, NOW).map((r) => r.id)).toEqual([1])
})

it("applies every update and history row in a single transaction", () => {
    const db = dbWith([{ id: 1 }, { id: 2 }])
    const out = applyUpdates(db, [
        { id: 1, patch: { stars: 80, stats_checked_at: NOW }, history: { kind: "insert", stars: 80, forks: 4 } },
        { id: 2, patch: { stars: 5, stats_checked_at: NOW }, history: { kind: "none" } },
    ], NOW)
    expect(out).toMatchObject({ rowsUpdated: 2, historyInserted: 1 })
    expect(db.prepare("SELECT stars FROM repos WHERE id=1").get()).toMatchObject({ stars: 80 })
})

it("extends last_seen_at without inserting when the value is unchanged", () => {
    const db = dbWith([{ id: 1 }])
    applyUpdates(db, [{ id: 1, patch: { stats_checked_at: NOW }, history: { kind: "insert", stars: 80, forks: 4 } }], "2026-08-01T00:00:00.000Z")
    const before = db.prepare(`SELECT id, first_seen_at FROM ${HISTORY_TABLE}`).get() as { id: number; first_seen_at: string }
    applyUpdates(db, [{ id: 1, patch: { stats_checked_at: NOW }, history: { kind: "touch", id: before.id } }], NOW)
    const after = db.prepare(`SELECT count(*) c, first_seen_at, last_seen_at FROM ${HISTORY_TABLE}`).get()
    // One row per actual change; the interval widens instead.
    expect(after).toMatchObject({ c: 1, first_seen_at: before.first_seen_at, last_seen_at: NOW })
})

it("writes nothing at all when one update in the batch is invalid", () => {
    const db = dbWith([{ id: 1 }])
    expect(() => applyUpdates(db, [{ id: 1, patch: { stars: 80 }, history: { kind: "none" } }, { id: 999999, patch: { stars: 1 }, history: { kind: "insert", stars: 1, forks: 0 } }], NOW)).toThrow()
    // Asserting "not 80" would also pass if the row vanished; assert the seeded value survived.
    expect(db.prepare("SELECT stars FROM repos WHERE id=1").get()).toMatchObject({ stars: null })
})
```

- [ ] **Step 2: Run, watch fail, implement.** `selectStaleRepos` uses the spec §2 SQL verbatim: `WHERE gone_at IS NULL OR stats_checked_at < datetime(?, '-7 days')` then `ORDER BY stats_checked_at IS NOT NULL, stats_checked_at, id LIMIT ?`. `applyUpdates` wraps everything in one `tx()` and **performs no I/O** — it receives fully-resolved data. Insert history as `(repo_id, first_seen_at, last_seen_at, stars, forks)` with `first = last = nowIso`; touch is `UPDATE … SET last_seen_at = ? WHERE id = ?`.
- [ ] **Step 3: Run tests + typecheck. Commit** — `feat(stats): stale selection and transactional updates`

---

### Task 5: The refresh CLI

**Files:** Create `src/refresh-stats.ts`; Modify `package.json`; Test `src/tests/refresh-stats.test.ts`

**Consumes** Tasks 1-4. **Produces:** `runRefresh(deps): Promise<{ exitCode: number; summary: Record<string, unknown> }>` where `deps` supplies `select`, `fetchStats`, `latest`, `apply`, `backup`, `now`, `total`, `deadlineMs` — so the whole run is testable with no network, no fs and no clock.

- [ ] **Step 1: Write the failing tests**

```typescript
it("writes nothing and exits non-zero when most fetches fail", async () => {
    const apply = vi.fn()
    const { exitCode } = await runRefresh(deps({ results: Array(10).fill({ kind: "transient", status: 500 }), apply }))
    // A flapping uplink must never be able to rewrite the corpus.
    expect(exitCode).not.toBe(0)
    expect(apply).not.toHaveBeenCalled()
})

it("aborts immediately on auth-failed without writing", async () => {
    const apply = vi.fn()
    const { exitCode, summary } = await runRefresh(deps({ results: [{ kind: "auth-failed" }], apply }))
    expect(exitCode).not.toBe(0)
    expect(apply).not.toHaveBeenCalled()
    expect(summary.stoppedReason).toBe("auth-failed")
})

it("stops on an exhausted rate limit instead of sleeping, keeping what it already has", async () => {
    const apply = vi.fn()
    await runRefresh(deps({ results: [okResult(80), okResult(5), { kind: "rate-limited", remaining: 0 }], apply }))
    expect(apply).toHaveBeenCalled()
    expect(apply.mock.calls[0][0]).toHaveLength(2)
})

it("caps the slice and reports when the cap bound", async () => {
    // Uncapped growth would consume the shared token and starve discover's own lookups.
    const { summary } = await runRefresh(deps({ total: 96_000, results: [] }))
    expect(summary.sliceRequested).toBe(1000)
    expect(summary.slice_capped).toBe(true)
})

it("takes the daily backup even when nothing needs updating", async () => {
    // discover only backs up after its resolved.length===0 early return, so a quiet
    // day would otherwise take no snapshot at all.
    const backup = vi.fn()
    await runRefresh(deps({ results: [], backup }))
    expect(backup).toHaveBeenCalled()
})

it("reports coverage as two integers, not a max age", async () => {
    const { summary } = await runRefresh(deps({ results: [okResult(80)] }))
    // One permanently unfetchable repo would pin a max-age metric at infinity forever.
    // toHaveProperty alone passes on `undefined`, so assert the types.
    expect(typeof summary.coverage_checked).toBe("number")
    expect(typeof summary.coverage_total).toBe("number")
    expect(summary).not.toHaveProperty("max_age_hours")
})

it("exits 0 without writing when there is nothing to check", async () => {
    // 0 attempted rows means 0/0 = NaN, and `NaN < 0.5` is false — three plausible
    // breaker implementations differ here. "Nothing to do" is not a failure.
    const apply = vi.fn()
    const { exitCode } = await runRefresh(deps({ results: [], apply }))
    expect(exitCode).toBe(0)
    expect(apply).not.toHaveBeenCalled()
})

it("applies everything in exactly one call, not once per repo", async () => {
    const apply = vi.fn()
    await runRefresh(deps({ results: [okResult(80), okResult(5), okResult(9)], apply }))
    // N short transactions inside the fetch loop would violate the no-I/O invariant.
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0][0]).toHaveLength(3)
})

it("stops at the internal deadline and writes what it collected", async () => {
    // TimeoutStartSec=25min would otherwise SIGTERM the run and discard every patch.
    const apply = vi.fn()
    const { exitCode } = await runRefresh(deps({ results: Array(400).fill(okResult(80)), apply, deadlineAfter: 100 }))
    expect(exitCode).toBe(0)
    expect(apply.mock.calls[0][0]).toHaveLength(100)
})
```

- [ ] **Step 2: Run, watch fail, implement.** Order: `backup()` first, unconditionally; `slice = min(ceil(total/24), 1000)` with `slice_capped: true` when the cap binds; `select()`; loop **sequentially** with a ~150 ms delay, stopping on `auth-failed`, on `rate-limited`, and at the internal deadline; build patches via `patchFor` and history via `historyAction` + `latest()`; **after** the loop, apply these rules in order:

  1. **`attempted === 0` → exit 0, breaker not evaluated, `apply` NOT called.** Nothing to do is not a failure, and `0/0` is `NaN`.
  2. aborted on `auth-failed` → exit 1, `apply` NOT called.
  3. `ok / attempted < 0.5` → exit 1, `apply` NOT called.
  4. otherwise → `apply(updates)` **exactly once**, exit 0.

  `total` is `SELECT count(*) FROM repos WHERE gone_at IS NULL`, so the slice tracks the population actually being swept.

  `coverage_checked` / `coverage_total` come from one query, using the helper so the window comparison is correct:

```sql
SELECT count(*) FILTER (WHERE stats_checked_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-26 hours')) AS coverage_checked,
       count(*) AS coverage_total
FROM repos WHERE gone_at IS NULL
```

  Always print one JSON line, **snake_case throughout**: `checked, updated, history_rows, unchanged, gone, resurrected, renamed, errors, rate_remaining, duration_ms, slice_requested, slice_capped, stopped_reason, history_rows_total, coverage_checked, coverage_total`.

  `--dry-run` **touches nothing** — no `apply`, no `backup` — and prints the summary it would have written. Runbook step 7 runs it on the live box before anything is armed. `--limit` overrides the computed slice.
- [ ] **Step 3: Write the CLI entry point** — `openDb(DB_PATH)`, wire the real deps, `process.exit(exitCode)`. Add `"refresh:stats": "tsx src/refresh-stats.ts"`.
- [ ] **Step 4: Run full suite + typecheck. Commit** — `feat(stats): hourly staleness-ordered refresh with history`

---

### Task 6: systemd unit and cutover runbook

**Files:** Create `deploy/systemd/x-monitor-refresh.service`, `deploy/systemd/x-monitor-refresh.timer`, `deploy/STATS-REFRESH-CUTOVER.md`

- [ ] **Step 1: Write the units**

```ini
# x-monitor-refresh.service
[Unit]
Description=x-monitor: refresh GitHub stats for a slice of the corpus

[Service]
Type=oneshot
WorkingDirectory=%h/x-monitor
ExecStart=/usr/bin/npm run refresh:stats
TimeoutStartSec=25min
```

```ini
# x-monitor-refresh.timer
[Unit]
Description=x-monitor: hourly GitHub stats refresh

[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
```

`WorkingDirectory` is mandatory — `dotenv` resolves `.env` relative to cwd. `Persistent=true` only works with `OnCalendar=`.

- [ ] **Step 2: Write the runbook** with this order and the reason for each step:
  1. `systemctl --user stop x-monitor-discover.service`. **`openDb` asserts the schema version exactly and `discover` re-opens the DB inside `runOnce` every ~15 min, while `main()`'s `--timer` loop ignores the return code.** So migrating under running code produces an infinite silent failure loop: `list-units --failed` stays empty, the unit stays `active`, and discovery is simply dead until someone reads the journal.
  2. If the window spans 10:00, `systemctl --user stop` + `disable x-monitor-publish.timer` (note: `mask` fails because a real unit file exists in `~/.config/systemd/user/`).
  3. `VACUUM INTO` a snapshot before touching anything.
  4. `scp` the code.
  5. `npm run migrate:history` → check the JSON: `result: "migrated"`, `userVersion: 2`, `repos` unchanged.
  6. Start discover; watch one cycle insert rows (proves v2 + the new `openDb` accept the live DB).
  7. `npm run refresh:stats -- --dry-run --limit 20` and read the summary before arming anything.
  8. Install the units, `systemctl --user daemon-reload`, `enable --now x-monitor-refresh.timer`.
  9. Watch one real run; confirm `repo_stats_history` gains rows and `stats_checked_at` starts filling.
  10. Re-enable the publish timer if it was disabled.
- [ ] **Step 3: Document rollback.** The schema is additive, so the normal path needs no data rollback: stop the refresh timer and revert only `refresh-stats.ts`, keeping the migration. Reverting `SCHEMA_VERSION` to 1 is NOT a rollback — it makes every opener reject the v2 database.

  If a snapshot must be restored, write these steps out — a `VACUUM INTO` snapshot is one fully-checkpointed file but the live store is **three** (`.sqlite`, `-wal`, `-shm`), and copying the snapshot over a live database leaves SQLite reconciling a WAL that belongs to a different database:

  1. `systemctl --user stop x-monitor-discover.service` and `stop`/`disable` the refresh timer.
  2. Confirm no process holds the store (`pgrep -af "discover-repos|refresh-stats"`).
  3. **Move all three files aside — do not delete**: `repos.sqlite`, `repos.sqlite-wal`, `repos.sqlite-shm`.
  4. Copy the snapshot to `data/repos.sqlite`.
  5. Verify before re-arming: `PRAGMA integrity_check` and `SELECT count(*) FROM repos`.
  6. Start discover, watch one cycle, then re-enable the timers.
- [ ] **Step 4: Commit** — `docs(deploy): stats refresh units and cutover runbook`

---

## Self-review

**Spec coverage:** §1→T1+T3+T4, §2→T4, §3→T2+T3, §4→T4+T5, §5→T5, §6→T5 (`backup` first, unconditional), §7→T6, §8→T1+T6. Naming table→Global Constraints. UTC rule→Global Constraints.

**Placeholders:** none — every task names its files, exports and npm script without depending on another task's prose.

**Type consistency:** `StatsResult`/`RepoStats` (T2) consumed by `patchFor` (T3) and `runRefresh` (T5). `HistoryRow`/`HISTORY_TABLE` (T1) consumed by `historyAction` (T3) and `latestHistory` (T4). `StatsPatch`/`HistoryAction` (T3) consumed by `RepoUpdate` (T4). `openDb`/`tx`/`DB_PATH` (existing) used in T1, T4, T5.

**Ordering:** T1 must land first — every later task's test fixtures need a v2 database. T5 depends on all of T1-T4. Nothing between them can be deployed alone: the whole branch ships together per T6.
