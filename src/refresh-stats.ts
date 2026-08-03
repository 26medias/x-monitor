// src/refresh-stats.ts
//
// The hourly sweep: refresh a slice of the corpus's GitHub stats and record history.
//
//   npm run refresh:stats                       one hourly slice
//   npm run refresh:stats -- --dry-run          decide everything, write nothing
//   npm run refresh:stats -- --limit 20         override the computed slice
//
// **All HTTP happens before the transaction opens.** `runRefresh` fetches every repo in
// the slice into memory and only then calls `apply` exactly once. An implementation that
// fetched inside the transaction would hold the write lock for the whole 10-15 minute
// run; `discover`'s `insertRepos` would then block on `BEGIN IMMEDIATE`, hit the 5s
// `busy_timeout`, throw, and discard an entire scrape plus its LLM spend — every hour,
// with the systemd unit still green.
//
// Every collaborator is injected, so the whole run is testable with no network, no
// filesystem and no clock.
import "dotenv/config"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { dailyBackup } from "./backup-db.ts"
import { DB_PATH, ISO_OFFSET_SQL, openDb } from "./db.ts"
import { fetchRepoStats, type StatsResult } from "./gh-stats.ts"
import { Logger } from "./log.ts"
import { HISTORY_TABLE, type HistoryRow } from "./schema-sql.ts"
import { historyAction, patchFor, type HistoryAction } from "./stats-patch.ts"
import { applyUpdates, latestHistory, selectStaleRepos, type RepoUpdate, type StaleRepo } from "./stats-repo.ts"

/** Hard ceiling on one run's slice, whatever the corpus grows to. */
export const SLICE_CAP = 1000

/** Target cadence: a full sweep spread across a day of hourly runs. */
const RUNS_PER_DAY = 24

/** Below this 200-rate over attempted rows, the run writes nothing and exits non-zero. */
const MIN_OK_RATE = 0.5

/** Pause between sequential fetches. Bursting approaches GitHub's secondary limit. */
const FETCH_DELAY_MS = 150

/** Internal deadline, comfortably inside the unit's `TimeoutStartSec=25min`. */
const DEADLINE_MS = 15 * 60_000

/** How far back a check still counts as coverage. Slightly over a day, on purpose. */
const COVERAGE_WINDOW = "-26 hours"

/** Snapshots kept by the daily backup, matching `discover`'s retention. */
const BACKUP_KEEP = 14

/** "N of M tracked repos checked recently" — never a max age. */
export interface Coverage {
    coverage_checked: number
    coverage_total: number
}

/** What `applyUpdates` reports back. Declared here so `apply` can be stubbed. */
export interface ApplyResult {
    rowsUpdated: number
    historyInserted: number
    historyTouched: number
}

/**
 * Everything the run touches outside itself. Nothing here reaches for a global: the
 * clock, the database and the network are all the caller's to supply.
 */
export interface RefreshDeps {
    /** The staleest `limit` repos as of `nowIso`. */
    select(limit: number, nowIso: string): StaleRepo[]
    /** One repo's stats. Called sequentially, never inside a transaction. */
    fetchStats(fullName: string): Promise<StatsResult>
    /** The repo's newest history interval, or `null` when it has never been observed. */
    latest(repoId: number): HistoryRow | null
    /** Writes every patch and history action, once, in one transaction. */
    apply(updates: RepoUpdate[], nowIso: string): ApplyResult
    /** Daily snapshot. Called first and unconditionally — see the ordering note below. */
    backup(nowIso: string): void
    /**
     * UTC ISO now. Called once for the run's single timestamp, then once per repo for
     * the deadline check.
     */
    now(): string
    /** `count(*) FROM repos WHERE gone_at IS NULL` — the population being swept. */
    total: number
    /** Milliseconds after which the run stops fetching and writes what it has. */
    deadlineMs: number
    /** Coverage counts for the summary, read after the write. */
    coverage(nowIso: string): Coverage
    /** Total rows in `repo_stats_history`, for the growth signal. */
    historyRowsTotal(): number
    /** Pause between fetches; 0 disables it. Defaults to 150 ms. */
    delayMs?: number
    /** `--limit`: overrides the computed slice. */
    limit?: number
    /** `--dry-run`: decide everything, call neither `backup` nor `apply`. */
    dryRun?: boolean
}

/** Why the fetch loop stopped early, or why nothing was written. */
type StoppedReason = "auth-failed" | "rate-limited" | "deadline" | "breaker" | null

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
}

/**
 * One hourly sweep. Returns the process exit code and the summary line to print.
 *
 * Ordering is deliberate:
 *
 *  1. `backup()` first and unconditionally. `discover` only reaches its own
 *     `dailyBackup` call after the `resolved.length === 0` early return, so on a day
 *     when no cycle discovers anything no snapshot is taken at all.
 *  2. Fetch the whole slice sequentially, stopping on `auth-failed`, on `rate-limited`
 *     (never sleep until reset inside an hourly job — the next hour resumes) and at the
 *     internal deadline.
 *  3. Only then decide whether to write, and write exactly once.
 *
 * The write decision, in order:
 *
 *  1. nothing attempted -> exit 0, breaker NOT evaluated (`0/0` is `NaN`, and "nothing
 *     to do" is not a failure),
 *  2. aborted on `auth-failed` -> exit 1, nothing written,
 *  3. 200-rate over *attempted* rows under 50% -> exit 1, nothing written,
 *  4. otherwise -> one `apply` call, exit 0.
 */
export async function runRefresh(deps: RefreshDeps): Promise<{ exitCode: number; summary: Record<string, unknown> }> {
    // One timestamp for the whole run: every patch, every history row and the staleness
    // cutoff share it, so two repos swept together sort identically next hour.
    const startedAt = deps.now()
    const startMs = Date.parse(startedAt)
    const dryRun = deps.dryRun === true
    const delayMs = deps.delayMs ?? FETCH_DELAY_MS

    if (!dryRun) deps.backup(startedAt)

    const computed = Math.ceil(deps.total / RUNS_PER_DAY)
    const capped = deps.limit === undefined && computed > SLICE_CAP
    const sliceRequested = deps.limit ?? Math.min(computed, SLICE_CAP)

    const stale = deps.select(sliceRequested, startedAt)

    const updates: RepoUpdate[] = []
    let attempted = 0
    let okCount = 0
    let errors = 0
    let gone = 0
    let resurrected = 0
    let renamed = 0
    let rateRemaining: number | null = null
    let stoppedReason: StoppedReason = null

    for (const repo of stale) {
        if (attempted > 0 && delayMs > 0) await sleep(delayMs)

        const fullName = `${repo.repo_author}/${repo.repo_name}`
        const result = await deps.fetchStats(fullName)
        attempted++

        if (result.kind === "auth-failed") {
            // The token is wrong or revoked: every remaining fetch would fail the same
            // way, and a 401-shaped run must never look like 314 dead repos.
            errors++
            stoppedReason = "auth-failed"
            break
        }
        if (result.kind === "rate-limited") {
            errors++
            rateRemaining = result.remaining
            stoppedReason = "rate-limited"
            break
        }
        if (result.kind !== "transient") rateRemaining = result.remaining

        const patch = patchFor(repo, result, startedAt)
        if (patch === null) {
            // transient: leave the row completely untouched so staleness ordering
            // retries it first next hour.
            errors++
        } else {
            let history: HistoryAction = { kind: "none" }
            if (result.kind === "ok") {
                okCount++
                history = historyAction(deps.latest(repo.id), { stars: result.stats.stars, forks: result.stats.forks })
                if (repo.gone_at !== null) resurrected++
                // Renames are not applied — GitHub's permanent 301 keeps the stored name
                // resolving — so this is a log-only signal.
                if (result.stats.fullName.toLowerCase() !== fullName.toLowerCase()) renamed++
            } else if (patch.gone_at !== undefined && patch.gone_at !== null) {
                gone++
            }
            updates.push({ id: repo.id, patch, history })
        }

        // Checked on every path, including the transient one: a flapping uplink spends
        // 15s per fetch, so a run that only ever fails must still respect the deadline.
        if (Date.parse(deps.now()) - startMs >= deps.deadlineMs) {
            stoppedReason = "deadline"
            break
        }
    }

    const rate = attempted === 0 ? 1 : okCount / attempted
    const breakerTripped = attempted > 0 && rate < MIN_OK_RATE
    if (breakerTripped && stoppedReason === null) stoppedReason = "breaker"

    const abort = stoppedReason === "auth-failed" || breakerTripped
    const wouldWrite = !abort && updates.length > 0
    const applied = wouldWrite && !dryRun ? deps.apply(updates, startedAt) : null

    const intendedInserts = updates.filter((u) => u.history.kind === "insert").length
    const intendedTouches = updates.filter((u) => u.history.kind === "touch").length

    const summary: Record<string, unknown> = {
        checked: attempted,
        // `applied` is null whenever nothing was written; on a dry run the intended
        // counts stand in, so the runbook's `--dry-run` step shows real numbers.
        updated: applied?.rowsUpdated ?? (wouldWrite ? updates.length : 0),
        history_rows: applied?.historyInserted ?? (wouldWrite ? intendedInserts : 0),
        unchanged: applied?.historyTouched ?? (wouldWrite ? intendedTouches : 0),
        gone,
        resurrected,
        renamed,
        errors,
        rate_remaining: rateRemaining,
        duration_ms: Date.parse(deps.now()) - startMs,
        slice_requested: sliceRequested,
        slice_capped: capped,
        stopped_reason: stoppedReason,
        dry_run: dryRun,
        history_rows_total: deps.historyRowsTotal(),
        ...deps.coverage(startedAt),
    }

    return { exitCode: abort ? 1 : 0, summary }
}

/* ── The database-backed summary queries ─────────────────────────── */

const TRACKED_SQL = `SELECT count(*) c FROM repos WHERE gone_at IS NULL`

/** The population the slice sizes itself against: everything not confirmed dead. */
export function countTracked(db: DatabaseSync): number {
    return Number((db.prepare(TRACKED_SQL).get() as { c: number }).c)
}

const HISTORY_TOTAL_SQL = `SELECT count(*) c FROM ${HISTORY_TABLE}`

/** Growth signal for the retention decision deferred to ~1 GB. */
export function countHistoryRows(db: DatabaseSync): number {
    return Number((db.prepare(HISTORY_TOTAL_SQL).get() as { c: number }).c)
}

/**
 * Coverage, not max age: one permanently unfetchable repo would pin a max-age metric at
 * infinity forever and stop carrying information on day two.
 *
 * The window goes through `ISO_OFFSET_SQL`. `datetime()` would render the cutoff as
 * "2026-08-02 10:00:00", and because 'T' sorts after ' ' every ISO timestamp on that
 * date compares greater — a repo checked 27h ago would be counted as covered.
 */
const COVERAGE_SQL = `
SELECT count(*) FILTER (WHERE stats_checked_at >= ${ISO_OFFSET_SQL}) AS coverage_checked,
       count(*) AS coverage_total
FROM repos WHERE gone_at IS NULL
`

export function readCoverage(db: DatabaseSync, nowIso: string): Coverage {
    const row = db.prepare(COVERAGE_SQL).get(nowIso, COVERAGE_WINDOW) as unknown as Coverage
    return { coverage_checked: Number(row.coverage_checked), coverage_total: Number(row.coverage_total) }
}

/* ── CLI ─────────────────────────────────────────────────────────── */

interface CliOpts {
    dryRun: boolean
    limit: number | undefined
    db: string
}

function parseArgs(argv: string[]): CliOpts {
    const out: CliOpts = { dryRun: false, limit: undefined, db: DB_PATH }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        const next = argv[i + 1]
        if (a === "--dry-run") out.dryRun = true
        else if (a === "--limit" && next) {
            const n = Number.parseInt(next, 10)
            if (!Number.isInteger(n) || n < 1) throw new Error(`--limit must be a positive integer, got ${next}`)
            out.limit = n
            i++
        } else if (a === "--db" && next) {
            out.db = next
            i++
        }
    }
    return out
}

async function main(): Promise<number> {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const dbPath = resolve(rootDir, opts.db)
    const logger = new Logger()
    const token = process.env.GITHUB_TOKEN

    const db = openDb(dbPath)
    try {
        const deps: RefreshDeps = {
            select: (limit, nowIso) => selectStaleRepos(db, limit, nowIso),
            fetchStats: (fullName) => fetchRepoStats(fullName, token),
            latest: (repoId) => latestHistory(db, repoId),
            apply: (updates, nowIso) => applyUpdates(db, updates, nowIso),
            backup: (nowIso) => {
                dailyBackup(db, join(dirname(dbPath), "backups"), nowIso, BACKUP_KEEP, logger)
            },
            now: () => new Date().toISOString(),
            total: countTracked(db),
            deadlineMs: DEADLINE_MS,
            coverage: (nowIso) => readCoverage(db, nowIso),
            historyRowsTotal: () => countHistoryRows(db),
            limit: opts.limit,
            dryRun: opts.dryRun,
        }

        const { exitCode, summary } = await runRefresh(deps)
        console.log(JSON.stringify(summary))
        return exitCode
    } finally {
        db.close()
    }
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().then(
        (code) => process.exit(code),
        (e) => {
            console.error(e)
            process.exit(1)
        },
    )
}
