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
import { LockHeldError, acquireLock } from "./lock.ts"
import { fetchRepoStats, type StatsResult } from "./gh-stats.ts"
import { Logger } from "./log.ts"
import { HISTORY_TABLE, type HistoryRow } from "./schema-sql.ts"
import { historyAction, patchFor, type HistoryAction, type StatsPatch } from "./stats-patch.ts"
import {
    applyUpdates,
    latestHistory,
    readDeathWindow,
    selectStaleRepos,
    type DeathWindow,
    type RepoUpdate,
    type StaleRepo,
} from "./stats-repo.ts"

/** Hard ceiling on one run's slice, whatever the corpus grows to. */
export const SLICE_CAP = 1000

/** Target cadence: a full sweep spread across a day of hourly runs. */
const RUNS_PER_DAY = 24

/** Below this 200-rate over attempted rows, the run writes nothing and exits non-zero. */
const MIN_OK_RATE = 0.5

/**
 * Every guard threshold, injected so a supervised cutover can loosen one for a few runs
 * without editing source on the appliance — and so the armed values can be echoed into the
 * summary, without which a journal line from a loosened run is indistinguishable from a
 * normal one and the exercise is unauditable afterwards.
 */
export interface Thresholds {
    /** Share of a slice that may be sentenced to death before the per-run guard fires. */
    maxLethalRate: number
    /** ...but only once this many rows are involved; on a tiny slice one death is 20%. */
    minLethalCount: number
    cumulativeWindow: string
    warnRate: number
    warnFloor: number
    refuseRate: number
    refuseFloor: number
}

/**
 * The refuse tier is NOT a catastrophe tripwire.
 *
 * Because a tripped run CAPS rather than refuses, and the window rolls, whatever it allows
 * is what a runaway gets — every window, forever. It is the permanent unattended erasure
 * entitlement. At 5% that was 473 repos a week against a plausible true death rate of
 * 1.8-18 a week; at 3% it is 284. Tightening costs almost nothing precisely because capping
 * meters legitimate deaths rather than blocking them: a real 300-death event still lands in
 * full, roughly three days later.
 *
 * The warn tier writes everything and only flags. Retune it once three clean weeks of
 * `deaths_7d` exist — that number has never been measured on a healthy corpus.
 */
export const DEFAULT_THRESHOLDS: Thresholds = {
    maxLethalRate: 0.1,
    minLethalCount: 10,
    cumulativeWindow: "-7 days",
    warnRate: 0.02,
    warnFloor: 150,
    refuseRate: 0.03,
    refuseFloor: 200,
}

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
    /** Deaths recorded inside the rolling window, and the population they are a share of. */
    deathWindow(nowIso: string, window: string): DeathWindow
    /** Guard thresholds; defaults to `DEFAULT_THRESHOLDS`. */
    thresholds?: Thresholds
    /** Pause between fetches; 0 disables it. Defaults to 150 ms. */
    delayMs?: number
    /** `--limit`: overrides the computed slice. */
    limit?: number
    /** `--dry-run`: decide everything, call neither `backup` nor `apply`. */
    dryRun?: boolean
}

/** Why the fetch loop stopped early, or why nothing was written. */
/**
 * Why FETCHING stopped — never why a write was refused.
 *
 * The two were one nullable field, assigned only when still null, so a lethal trip after a
 * deadline was invisible in the one line an operator reads. Write-guards now report through
 * `guards`, which is a list precisely because several can fire at once.
 */
type StoppedReason = "auth-failed" | "rate-limited" | "deadline" | null

/** Every write-guard that fired. `guards != []` is the whole triage. */
type Guard = "breaker" | "lethal-rate" | "cumulative-warn" | "cumulative-cap"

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
 *     internal deadline. A `blocked` repo stops nothing: it is a determinate answer about
 *     one repo, not a statement about the run, so it is neither an error nor a break.
 *     It stays out of `okCount` all the same, so a slice that comes back entirely blocked
 *     trips the breaker instead of marking the corpus dead. `forbidden` behaves the same
 *     way: determinate, non-fatal, and excluded from `okCount` so a middlebox answering
 *     403 for everything trips the breaker rather than stamping the whole corpus checked.
 *  3. Only then decide whether to write, and write exactly once.
 *
 * The write decision, in order:
 *
 *  1. nothing attempted -> exit 0, breaker NOT evaluated (`0/0` is `NaN`, and "nothing
 *     to do" is not a failure),
 *  2. aborted on `auth-failed` -> exit 1, nothing written,
 *  3. 200-rate over *attempted* rows under 50% -> exit 1, deaths neutralised, checks kept,
 *  4. too many rows sentenced to death in one run -> exit 1, and one `apply` call with
 *     every death neutralised to a bare `stats_checked_at`,
 *  5. otherwise -> one `apply` call, exit 0.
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
    let blocked = 0
    let forbidden = 0
    let resurrected = 0
    let renamed = 0
    let rateRemaining: number | null = null
    let stoppedReason: StoppedReason = null
    // Counted per run, not consecutively: genuine quota exhaustion produces one on every
    // subsequent row, so the second arrives immediately, while a middlebox answering 403/429
    // for one repo path produces one and then the next row succeeds. Breaking on the first
    // let a single repo stop the entire sweep — and since an aborted run wrote nothing, that
    // repo kept a null sort key and did it again every hour.
    let rateLimitedSeen = 0
    // Kept for the cap's ordering: the stored first-sighting time, which a confirming patch
    // does not change. Ordering by it means "the deaths we are most confident about" and,
    // crucially, it DRAINS — a row deferred this run is older than next run's arrivals, so
    // it rises. Ordering by `id` alone is a fixed priority, not a queue: under saturation
    // the low-id cohort wins the budget every run and high-id repos never die at all.
    const missingSinceById = new Map<number, string | null>()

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
        if (result.kind === "rate-limited") rateLimitedSeen++
        if (result.kind !== "transient") rateRemaining = result.remaining

        // Keyed off the RESULT, not off `patch === null`. Indeterminate results now produce
        // a patch (they record when we asked), so keying off the patch would have silently
        // zeroed `errors` — and a total outage would report errors 0 with coverage rising,
        // destroying the one signal an operator actually has.
        if (isIndeterminate(result.kind)) errors++

        missingSinceById.set(repo.id, repo.missing_since)
        const patch = patchFor(repo, result, startedAt)
        if (patch !== null) {
            if (result.kind === "blocked") blocked++
            if (result.kind === "forbidden") forbidden++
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

        // After the push, so the row that triggered it still records that we asked.
        if (rateLimitedSeen >= 2) {
            stoppedReason = "rate-limited"
            break
        }

        // Checked on every path, including the transient one: a flapping uplink spends
        // 15s per fetch, so a run that only ever fails must still respect the deadline.
        if (Date.parse(deps.now()) - startMs >= deps.deadlineMs) {
            stoppedReason = "deadline"
            break
        }
    }

    const th = deps.thresholds ?? DEFAULT_THRESHOLDS
    const guards: Guard[] = []

    const rate = attempted === 0 ? 1 : okCount / attempted
    const breakerTripped = attempted > 0 && rate < MIN_OK_RATE
    if (breakerTripped) guards.push("breaker")

    // Counted over ROWS carrying a death, not over event counters: `gone + blocked` double
    // counts a block that confirms in the same run, and misses a mass 404 on the run that
    // starts it, because `gone` only increments on the confirming sighting.
    const lethal = updates.filter((u) => carriesDeath(u.patch)).length
    const lethalTripped = lethal >= th.minLethalCount && lethal > attempted * th.maxLethalRate
    if (lethalTripped) guards.push("lethal-rate")

    // Only a failed token still refuses the write outright. A 401 lands on the first row,
    // so there is essentially nothing collected to discard.
    //
    // The breaker deliberately no longer aborts. "Most fetches failed, so trust none of
    // them" is a fair reason to refuse the DECISIONS, and no reason at all to refuse the
    // CHECKS: discarding the batch leaves every row — including the healthy minority —
    // unstamped, first in the staleness ordering next hour, and the run repeats forever.
    // That is the wedge shape this file has now produced three times.
    const abort = stoppedReason === "auth-failed"
    const wouldWrite = !abort && updates.length > 0

    // A tripped guard REFUSES THE DEATHS, it does not refuse the run. Neutralising is also
    // what keeps the guard effective: merely DROPPING the lethal rows would leave them
    // unstamped and therefore first in line next hour, where they are a small share of a
    // full slice and sail through.
    const distrusted = lethalTripped || breakerTripped
    let toApply = distrusted ? updates.map((u) => neutraliseDeath(u, startedAt)) : updates

    // ── the rolling budget, computed AFTER neutralisation ──────────
    //
    // Order matters. Counting deaths from the pre-neutralisation set would charge the
    // budget for deaths that were never written, and that charge would then suppress the
    // NEXT run's legitimate ones.
    const window = deps.deathWindow(startedAt, th.cumulativeWindow)
    const warnBudget = Math.max(th.warnFloor, Math.round(th.warnRate * window.population))
    const refuseBudget = Math.max(th.refuseFloor, Math.round(th.refuseRate * window.population))
    const allowance = Math.max(0, refuseBudget - window.recent)

    const pending = toApply.filter((u) => u.patch.gone_at != null)
    let cappedDeaths = 0
    if (pending.length > allowance) {
        // Keep the deaths we are most confident about — longest confirmed missing first.
        const keep = new Set(
            [...pending]
                .sort(
                    (a, b) =>
                        (missingSinceById.get(a.id) ?? "").localeCompare(missingSinceById.get(b.id) ?? "") ||
                        a.id - b.id,
                )
                .slice(0, allowance)
                .map((u) => u.id),
        )
        toApply = toApply.map((u) =>
            u.patch.gone_at != null && !keep.has(u.id) ? neutraliseDeath(u, startedAt) : u,
        )
        cappedDeaths = pending.length - allowance
        guards.push("cumulative-cap")
    }
    const deathsWritten = pending.length - cappedDeaths

    // Armed only when this run actually decided a death. Otherwise an exhausted budget
    // would fire on every quiet run for a whole window — 168 consecutive failures refusing
    // nothing, which is exactly how an exit code stops meaning anything.
    const budgetExhausted = window.recent + deathsWritten > warnBudget
    if (deathsWritten > 0 && budgetExhausted) guards.push("cumulative-warn")

    const applied = wouldWrite && !dryRun ? deps.apply(toApply, startedAt) : null

    const intendedInserts = toApply.filter((u) => u.history.kind === "insert").length
    const intendedTouches = toApply.filter((u) => u.history.kind === "touch").length
    // Counted from patch SHAPES, not by subtracting from `applied.rowsUpdated`: that counts
    // real `changes`, and a patch for a vanished repo id is a documented silent `changes: 0`,
    // so the subtraction could under-report or go negative.
    const attemptsRecorded = toApply.filter((u) => isAttemptOnly(u.patch)).length
    const substantive = toApply.length - attemptsRecorded

    const summary: Record<string, unknown> = {
        checked: attempted,
        // `applied` is null whenever nothing was written; on a dry run the intended
        // counts stand in, so the runbook's `--dry-run` step shows real numbers.
        // Rows that received refreshed data. Recording an attempt is not an update of
        // anything anyone cares about, so it is reported separately.
        updated: wouldWrite ? substantive : 0,
        attempts_recorded: wouldWrite ? attemptsRecorded : 0,
        rows_written: applied?.rowsUpdated ?? 0,
        history_rows: applied?.historyInserted ?? (wouldWrite ? intendedInserts : 0),
        unchanged: applied?.historyTouched ?? (wouldWrite ? intendedTouches : 0),
        gone,
        blocked,
        forbidden,
        resurrected,
        renamed,
        errors,
        rate_remaining: rateRemaining,
        duration_ms: Date.parse(deps.now()) - startMs,
        slice_requested: sliceRequested,
        slice_capped: capped,
        stopped_reason: stoppedReason,
        guards,
        lethal_rows: lethal,
        deaths_written: deathsWritten,
        deaths_capped: cappedDeaths,
        deaths_7d: window.recent,
        death_budget: refuseBudget,
        death_budget_remaining: allowance,
        death_budget_warn: warnBudget,
        death_budget_exhausted: budgetExhausted,
        tracked_total: window.population,
        ok: okCount,
        // Echoed so a journal line from a supervised run with a loosened guard is
        // distinguishable from a normal one after the fact.
        thresholds: th,
        dry_run: dryRun,
        history_rows_total: deps.historyRowsTotal(),
        ...deps.coverage(startedAt),
    }

    return { exitCode: abort || guards.length > 0 ? 1 : 0, summary }
}

/** Results that tell us nothing about the repo, only that the attempt failed. */
function isIndeterminate(kind: StatsResult["kind"]): boolean {
    return kind === "rate-limited" || kind === "transient"
}

/** A patch that only records an attempt, carrying no refreshed data. */
function isAttemptOnly(patch: StatsPatch): boolean {
    const keys = Object.keys(patch)
    return keys.length > 0 && keys.every((k) => k === "last_attempt_at")
}

/** True when this patch moves a repo towards death, rather than merely recording a check. */
function carriesDeath(patch: StatsPatch): boolean {
    // `!= null` on purpose: the `ok` path writes an explicit `missing_since: null` /
    // `gone_at: null` to resurrect, which is the opposite of a death.
    return patch.gone_at != null || patch.missing_since != null
}

/**
 * The same row, stamped as checked but with every death field stripped.
 *
 * The check itself is kept deliberately: it is true, and it is what stops the row leading
 * the staleness ordering forever.
 *
 * `history: none` is defence in depth rather than a live path — a death-carrying patch
 * never has a history action today, because only the `ok` branch produces one and `ok`
 * never carries a death. It matters the moment some future branch does both.
 *
 * The `?? nowIso` fallback is the same kind of insurance. `runPatch` silently drops
 * undefined columns, so a patch that reached here without a `stats_checked_at` would
 * become an empty UPDATE: zero changes, no error, and a row left unstamped — the exact
 * self-perpetuating failure this function exists to prevent.
 */
function neutraliseDeath(update: RepoUpdate, nowIso: string): RepoUpdate {
    if (!carriesDeath(update.patch)) return update
    return {
        id: update.id,
        patch: { stats_checked_at: update.patch.stats_checked_at ?? nowIso },
        history: { kind: "none" },
    }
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
    thresholds: Thresholds
}

/** A positive number from the environment, or the default. Rejects nonsense loudly. */
function envNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const raw = env[name]
    if (raw === undefined || raw === "") return fallback
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got ${raw}`)
    return n
}

/**
 * Thresholds from the environment, defaults otherwise.
 *
 * The supervised backlog catch-up needs one guard loosened for a few runs. Doing that by
 * editing constants on the appliance diverges the running tree from the committed revision,
 * leaves no record that a run used a loosened guard, and — if the operator walks away with
 * the timer armed — that value is what runs hourly, forever, with the corpus-erasure guard
 * effectively off and nothing failed.
 */
export function thresholdsFromEnv(env: NodeJS.ProcessEnv): Thresholds {
    const d = DEFAULT_THRESHOLDS
    return {
        maxLethalRate: envNumber(env, "STATS_MAX_LETHAL_RATE", d.maxLethalRate),
        minLethalCount: envNumber(env, "STATS_MIN_LETHAL_COUNT", d.minLethalCount),
        cumulativeWindow: env.STATS_CUMULATIVE_WINDOW || d.cumulativeWindow,
        warnRate: envNumber(env, "STATS_CUMULATIVE_WARN_RATE", d.warnRate),
        warnFloor: envNumber(env, "STATS_CUMULATIVE_WARN_FLOOR", d.warnFloor),
        refuseRate: envNumber(env, "STATS_CUMULATIVE_REFUSE_RATE", d.refuseRate),
        refuseFloor: envNumber(env, "STATS_CUMULATIVE_REFUSE_FLOOR", d.refuseFloor),
    }
}

function parseArgs(argv: string[]): CliOpts {
    const out: CliOpts = { dryRun: false, limit: undefined, db: DB_PATH, thresholds: thresholdsFromEnv(process.env) }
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
        } else if (a === "--max-lethal-rate" && next) {
            // Passed BY HAND during a supervised catch-up, never set in the unit file. The
            // armed value is echoed into the summary so the journal records that this run
            // ran with a loosened guard.
            const n = Number(next)
            if (!Number.isFinite(n) || n <= 0 || n > 1) throw new Error(`--max-lethal-rate must be in (0,1], got ${next}`)
            out.thresholds = { ...out.thresholds, maxLethalRate: n }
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

    // Taken before the store is opened, and never held by anything else: the sweep reads a
    // slice, spends minutes on HTTP, then writes values derived from what it read at the
    // start, so two overlapping runs are a lost update with no error anywhere. The runbook
    // tells an operator to hand-run this during a cutover, and the timer does not know.
    let release: () => void
    try {
        release = acquireLock(`${dbPath}.refresh.lock`)
    } catch (err) {
        if (!(err instanceof LockHeldError)) throw err
        // Non-zero on purpose. A scheduled run that did not happen is not a success, and
        // this appliance has been bitten repeatedly by skips that reported none.
        console.log(JSON.stringify({ skipped: "lock-held", holder: err.pid, db: dbPath }))
        return 1
    }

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
            deathWindow: (nowIso, window) => readDeathWindow(db, nowIso, window),
            thresholds: opts.thresholds,
            limit: opts.limit,
            dryRun: opts.dryRun,
        }

        const { exitCode, summary } = await runRefresh(deps)
        console.log(JSON.stringify(summary))
        return exitCode
    } finally {
        db.close()
        release()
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
