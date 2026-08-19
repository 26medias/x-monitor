// src/stats-repo.ts
//
// The store half of the stats refresh: which rows to check, what history they already
// have, and one transaction that writes everything the run decided.
//
// **The transaction contains no I/O.** `applyUpdates` receives fully-resolved data and
// performs no HTTP of any kind. An implementation that fetched inside `tx()` would hold
// the write lock for the whole run; `discover`'s `insertRepos` would then block on
// `BEGIN IMMEDIATE`, hit `busy_timeout` after 5s, throw, and discard an entire scrape
// plus its LLM spend — every hour, with the systemd unit still green.
import type { DatabaseSync, StatementSync } from "node:sqlite"
import { ISO_OFFSET_SQL, tx } from "./db.ts"
import { HISTORY_TABLE, type HistoryRow } from "./schema-sql.ts"
import { GITHUB_OWNED, type HistoryAction, type StatsPatch } from "./stats-patch.ts"

/** Everything selection hands the caller: enough for `patchFor` plus the API path. */
export interface StaleRepo {
    id: number
    repo_author: string
    repo_name: string
    missing_since: string | null
    gone_at: string | null
    language: string
}

/** How long a confirmed-dead repo waits between re-checks. Demoted, never excluded. */
const GONE_RECHECK_OFFSET = "-7 days"

/**
 * Goned repos are demoted to weekly rather than excluded: excluding them would make the
 * resurrection clause in `patchFor` unreachable dead code, so a repo flipped private for
 * 25 hours would stay dead forever after coming back.
 *
 * The cutoff goes through `ISO_OFFSET_SQL`, not `datetime()`. `datetime()` emits
 * "2026-07-27 12:00:00", and because 'T' sorts after ' ' a row 12h older than that cutoff
 * compares as newer and is silently skipped for up to a day.
 *
 * `stats_checked_at IS NOT NULL` sorts false (0) first, so never-checked rows lead,
 * then the oldest check, then `id` to make the order total.
 */
const SELECT_STALE_SQL = `
SELECT id, repo_author, repo_name, missing_since, gone_at, language
FROM repos
WHERE gone_at IS NULL OR stats_checked_at < ${ISO_OFFSET_SQL}
ORDER BY max(coalesce(stats_checked_at, ''), coalesce(last_attempt_at, '')), id
LIMIT ?
`

/** The `limit` staleest repos as of `nowIso`, never-checked first. */
export function selectStaleRepos(db: DatabaseSync, limit: number, nowIso: string): StaleRepo[] {
    return db.prepare(SELECT_STALE_SQL).all(nowIso, GONE_RECHECK_OFFSET, limit) as unknown as StaleRepo[]
}

const LATEST_HISTORY_SQL = `
SELECT id, repo_id, first_seen_at, last_seen_at, stars, forks
FROM ${HISTORY_TABLE}
WHERE repo_id = ?
ORDER BY first_seen_at DESC, id DESC
LIMIT 1
`

/**
 * The repo's newest validity interval, or `null` when it has never been observed —
 * exactly what `historyAction` expects. `id DESC` breaks the tie when two intervals
 * share a `first_seen_at`, which happens whenever a value flips back within one run.
 */
export function latestHistory(db: DatabaseSync, repoId: number): HistoryRow | null {
    const row = db.prepare(LATEST_HISTORY_SQL).get(repoId) as unknown as HistoryRow | undefined
    return row ?? null
}

const DEATH_WINDOW_SQL = `
SELECT count(*) FILTER (WHERE gone_at >= ${ISO_OFFSET_SQL}) AS recent,
       count(*) FILTER (WHERE gone_at IS NULL OR gone_at >= ${ISO_OFFSET_SQL}) AS population
FROM repos
`

/** Deaths recorded inside the window, and the population the budget is a share of. */
export interface DeathWindow {
    recent: number
    population: number
}

/**
 * Reads the rolling death window.
 *
 * The population deliberately counts live rows PLUS the ones that died inside the window,
 * rather than live rows alone. `recent` and a live-only denominator are disjoint sets, so
 * the budget would shrink as the numerator grew — the guard loosening in proportion to how
 * badly it was already failing. A frozen `count(*)` has the opposite flaw: it never shrinks,
 * so a corpus half consumed by a runaway would be protected at twice the stated rate.
 *
 * The cutoff goes through `ISO_OFFSET_SQL`, never `datetime()`, which renders
 * "2026-08-12 10:00:00" — and since 'T' sorts after ' ', a death six hours OUTSIDE a 7-day
 * window compares as inside it.
 */
export function readDeathWindow(db: DatabaseSync, nowIso: string, window: string): DeathWindow {
    const row = db.prepare(DEATH_WINDOW_SQL).get(nowIso, window, nowIso, window) as unknown as DeathWindow
    return { recent: Number(row.recent), population: Number(row.population) }
}

/** One repo's fully-decided outcome: what to write, and what history it implies. */
export interface RepoUpdate {
    id: number
    patch: StatsPatch
    history: HistoryAction
}

const HISTORY_INSERT_SQL = `
INSERT INTO ${HISTORY_TABLE} (repo_id, first_seen_at, last_seen_at, stars, forks) VALUES (?, ?, ?, ?, ?)
`

const HISTORY_TOUCH_SQL = `UPDATE ${HISTORY_TABLE} SET last_seen_at = ? WHERE id = ?`

/**
 * Applies every patch and history action in one `BEGIN IMMEDIATE`, or none of them.
 *
 * Not chunked: chunking would multiply the lock-acquisition windows against `discover`
 * and buy nothing, since ~300 UPDATEs run in well under the 5,000 ms busy timeout.
 *
 * A new interval is inserted with `first_seen_at = last_seen_at = nowIso`; a touch only
 * widens `last_seen_at`, so the row keeps the moment the value actually appeared.
 */
export function applyUpdates(
    db: DatabaseSync,
    updates: RepoUpdate[],
    nowIso: string,
): { rowsUpdated: number; historyInserted: number; historyTouched: number } {
    return tx(db, () => {
        const insert = db.prepare(HISTORY_INSERT_SQL)
        const touch = db.prepare(HISTORY_TOUCH_SQL)
        // One prepared statement per distinct column set, not per row.
        const updaters = new Map<string, StatementSync>()

        let rowsUpdated = 0
        let historyInserted = 0
        let historyTouched = 0

        for (const u of updates) {
            rowsUpdated += runPatch(db, updaters, u.id, u.patch)
            if (u.history.kind === "insert") {
                // A repo_id with no `repos` row violates the foreign key and throws here,
                // which is what makes an invalid batch write nothing at all — the matching
                // `UPDATE repos ... WHERE id = <missing>` is a silent `changes: 0`.
                historyInserted += Number(
                    insert.run(u.id, nowIso, nowIso, u.history.stars, u.history.forks).changes,
                )
            } else if (u.history.kind === "touch") {
                historyTouched += Number(touch.run(nowIso, u.history.id).changes)
            }
        }

        return { rowsUpdated, historyInserted, historyTouched }
    })
}

/**
 * `UPDATE repos SET <patched columns> WHERE id = ?`, returning the rows it changed.
 *
 * Column names are read off `GITHUB_OWNED` rather than off the patch object, so the only
 * identifiers that can ever reach the SQL are the eight GitHub-owned columns — the
 * LLM-owned ones are unreachable even if a caller smuggles extra keys past the type.
 * An explicit `null` is written (that is the resurrection path); only `undefined` — a key
 * the patch never mentioned — is skipped.
 */
function runPatch(db: DatabaseSync, cache: Map<string, StatementSync>, id: number, patch: StatsPatch): number {
    const cols = GITHUB_OWNED.filter((c) => patch[c] !== undefined)
    if (cols.length === 0) return 0

    const key = cols.join(",")
    let stmt = cache.get(key)
    if (stmt === undefined) {
        stmt = db.prepare(`UPDATE repos SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`)
        cache.set(key, stmt)
    }

    const params = [...cols.map((c) => patch[c] ?? null), id]
    return Number(stmt.run(...params).changes)
}
