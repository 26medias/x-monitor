// src/tests/refresh-stats.test.ts
import { describe, it, expect, vi } from "vitest"
import type { DatabaseSync } from "node:sqlite"
import { openDb } from "../db.ts"
import { REPOS_SCHEMA } from "../schema-sql.ts"
import type { StatsResult } from "../gh-stats.ts"
import type { StaleRepo } from "../stats-repo.ts"
import { countHistoryRows, countTracked, readCoverage, runRefresh, type RefreshDeps } from "../refresh-stats.ts"

const NOW = "2026-08-03T12:00:00.000Z"
const BASE_MS = Date.parse(NOW)

const staleRepo = (id: number, over: Partial<StaleRepo> = {}): StaleRepo => ({
    id,
    repo_author: "a",
    repo_name: "b",
    missing_since: null,
    gone_at: null,
    language: "TS",
    ...over,
})

const okResult = (stars: number, forks = 4, fullName = "a/b"): StatsResult => ({
    kind: "ok",
    remaining: 4999,
    stats: { fullName, stars, forks, language: "TS", pushedAt: "2026-08-01T00:00:00Z", archived: false },
})

interface Over {
    results?: StatsResult[]
    select?: RefreshDeps["select"]
    latest?: RefreshDeps["latest"]
    apply?: RefreshDeps["apply"]
    backup?: RefreshDeps["backup"]
    total?: number
    deadlineAfter?: number
    dryRun?: boolean
    limit?: number
}

/**
 * A whole run with no network, no filesystem and no clock.
 *
 * `now()` advances one millisecond per call and the run calls it once at the start and
 * then once per repo, so `deadlineAfter: 100` means "stop after 100 repos". `total`
 * defaults to 24x the number of canned results so the computed slice covers them all.
 */
function deps(over: Over = {}): RefreshDeps {
    const results = over.results ?? []
    let tick = 0
    let next = 0
    return {
        select:
            over.select ??
            ((limit: number) => Array.from({ length: Math.min(limit, results.length) }, (_, i) => staleRepo(i + 1))),
        fetchStats: async () => results[next++] ?? { kind: "transient", status: null },
        latest: over.latest ?? (() => null),
        apply: over.apply ?? vi.fn(() => ({ rowsUpdated: 0, historyInserted: 0, historyTouched: 0 })),
        backup: over.backup ?? vi.fn(),
        now: () => new Date(BASE_MS + tick++).toISOString(),
        total: over.total ?? results.length * 24,
        deadlineMs: over.deadlineAfter ?? 3_600_000,
        coverage: () => ({ coverage_checked: 1, coverage_total: 2 }),
        historyRowsTotal: () => 0,
        delayMs: 0,
        dryRun: over.dryRun ?? false,
        limit: over.limit,
    }
}

describe("runRefresh", () => {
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
        expect(summary.stopped_reason).toBe("auth-failed")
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
        expect(summary.slice_requested).toBe(1000)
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

    it("stamps one timestamp on every row of a run", async () => {
        // A per-row clock would make two repos checked in the same sweep sort differently
        // next hour, and would put two first_seen_at values on one observation.
        const apply = vi.fn()
        await runRefresh(deps({ results: [okResult(80), okResult(5)], apply }))
        const [updates, nowIso] = apply.mock.calls[0] as [{ patch: { stats_checked_at?: string } }[], string]
        expect(nowIso).toBe(NOW)
        expect(updates.map((u) => u.patch.stats_checked_at)).toEqual([NOW, NOW])
    })

    it("touches nothing at all on a dry run but still reports what it would do", async () => {
        const apply = vi.fn()
        const backup = vi.fn()
        const { exitCode, summary } = await runRefresh(deps({ results: [okResult(80)], apply, backup, dryRun: true }))
        expect(apply).not.toHaveBeenCalled()
        expect(backup).not.toHaveBeenCalled()
        expect(exitCode).toBe(0)
        expect(summary).toMatchObject({ checked: 1, updated: 1, history_rows: 1 })
    })

    it("honours an explicit --limit over the computed slice", async () => {
        const select = vi.fn((_limit: number, _nowIso: string) => [staleRepo(1)])
        await runRefresh(deps({ results: [okResult(80)], select, total: 96_000, limit: 5 }))
        expect(select.mock.calls[0][0]).toBe(5)
    })

    it("counts a rename without applying it", async () => {
        // GitHub's permanent 301 means the stored name keeps resolving; the count is a signal.
        const apply = vi.fn()
        const { summary } = await runRefresh(deps({ results: [okResult(80, 4, "a/renamed")], apply }))
        expect(summary.renamed).toBe(1)
        const [updates] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(updates[0].patch).not.toHaveProperty("repo_name")
    })

    it("counts a confirmed death and a resurrection separately", async () => {
        const gone = await runRefresh(
            deps({
                results: [{ kind: "not-found", remaining: 10 }],
                select: () => [staleRepo(1, { missing_since: "2026-08-01T00:00:00.000Z" })],
            }),
        )
        expect(gone.summary).toMatchObject({ gone: 1, resurrected: 0 })

        const back = await runRefresh(
            deps({
                results: [okResult(80)],
                select: () => [staleRepo(1, { missing_since: "2026-08-01T00:00:00.000Z", gone_at: "2026-08-02T00:00:00.000Z" })],
            }),
        )
        expect(back.summary).toMatchObject({ gone: 0, resurrected: 1 })
    })

    it("reports every key of the summary contract in snake_case", async () => {
        const { summary } = await runRefresh(deps({ results: [okResult(80)] }))
        for (const key of [
            "checked",
            "updated",
            "history_rows",
            "unchanged",
            "gone",
            "resurrected",
            "renamed",
            "errors",
            "rate_remaining",
            "duration_ms",
            "slice_requested",
            "slice_capped",
            "stopped_reason",
            "history_rows_total",
            "coverage_checked",
            "coverage_total",
        ]) {
            expect(Object.keys(summary)).toContain(key)
        }
    })
})

/* ── The database-backed summary queries ─────────────────────────── */

/** A v2 in-memory store seeded with `rows`. Never touches data/repos.sqlite. */
function dbWith(rows: { id: number; stats_checked_at?: string | null; gone_at?: string | null }[]): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    const stmt = db.prepare(`
        INSERT INTO repos (id, repo_author, repo_name, repo_url, created_at, stats_checked_at, gone_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    for (const r of rows) {
        stmt.run(r.id, "a", `r${r.id}`, `https://github.com/a/r${r.id}`, NOW, r.stats_checked_at ?? null, r.gone_at ?? null)
    }
    return db
}

describe("readCoverage", () => {
    it("counts a row checked 25h ago and excludes one checked 27h ago", () => {
        // NOW is 2026-08-03T12:00Z, so the window opens at 2026-08-02T10:00Z. With
        // datetime() that cutoff renders as "2026-08-02 10:00:00" and every ISO
        // timestamp on that date compares greater, so the 27h row would be counted as
        // covered and the metric would quietly overstate coverage. This pins ISO_OFFSET_SQL.
        const db = dbWith([
            { id: 1, stats_checked_at: "2026-08-02T11:00:00.000Z" }, // 25h ago — covered
            { id: 2, stats_checked_at: "2026-08-02T09:00:00.000Z" }, // 27h ago — not covered
        ])
        expect(readCoverage(db, NOW)).toEqual({ coverage_checked: 1, coverage_total: 2 })
    })

    it("counts a never-checked row in the total but not in the covered count", () => {
        const db = dbWith([{ id: 1, stats_checked_at: null }])
        expect(readCoverage(db, NOW)).toEqual({ coverage_checked: 0, coverage_total: 1 })
    })

    it("leaves confirmed-dead repos out of both counts", () => {
        // They are swept weekly, so counting them would peg coverage below 100% forever.
        const db = dbWith([
            { id: 1, stats_checked_at: NOW },
            { id: 2, stats_checked_at: NOW, gone_at: "2026-07-01T00:00:00.000Z" },
        ])
        expect(readCoverage(db, NOW)).toEqual({ coverage_checked: 1, coverage_total: 1 })
    })
})

describe("countTracked", () => {
    it("counts the population the sweep is sizing itself against", () => {
        const db = dbWith([{ id: 1 }, { id: 2, gone_at: "2026-07-01T00:00:00.000Z" }, { id: 3 }])
        expect(countTracked(db)).toBe(2)
    })
})

describe("countHistoryRows", () => {
    it("starts at zero on a freshly migrated store", () => {
        expect(countHistoryRows(dbWith([{ id: 1 }]))).toBe(0)
    })
})
