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
    deathWindow?: RefreshDeps["deathWindow"]
    thresholds?: RefreshDeps["thresholds"]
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
        deathWindow: over.deathWindow ?? (() => ({ recent: 0, population: 10_000 })),
        thresholds: over.thresholds,
        delayMs: 0,
        dryRun: over.dryRun ?? false,
        limit: over.limit,
    }
}

describe("runRefresh", () => {
    it("writes no stats and exits non-zero when most fetches fail", async () => {
        const apply = vi.fn()
        const { exitCode } = await runRefresh(deps({ results: Array(10).fill({ kind: "transient", status: 500 }), apply }))
        // A flapping uplink must never be able to rewrite the corpus...
        expect(exitCode).not.toBe(0)
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(written.every((u) => Object.keys(u.patch).join() === "last_attempt_at")).toBe(true)
        // ...but it must still record that we ASKED, or every one of these rows keeps a
        // null sort key, leads the queue again next hour, and the run repeats forever.
        expect(written).toHaveLength(10)
    })

    it("aborts immediately on auth-failed without writing", async () => {
        const apply = vi.fn()
        const { exitCode, summary } = await runRefresh(deps({ results: [{ kind: "auth-failed" }], apply }))
        expect(exitCode).not.toBe(0)
        expect(apply).not.toHaveBeenCalled()
        expect(summary.stopped_reason).toBe("auth-failed")
    })

    it("stops on the SECOND rate limit instead of sleeping, keeping what it already has", async () => {
        // Genuine exhaustion produces one on every subsequent row, so the second arrives
        // immediately. One alone is far more likely to be a middlebox answering for a
        // single repo path — and breaking on that let one repo stop the whole sweep, which,
        // since an aborted run writes nothing, it then did every hour forever.
        const apply = vi.fn()
        const limited = { kind: "rate-limited", remaining: 0 } as StatsResult
        const { summary } = await runRefresh(
            deps({ results: [okResult(80), limited, okResult(5), limited, okResult(9)], apply }),
        )
        expect(summary.stopped_reason).toBe("rate-limited")
        // Stopped at the second one, so the fifth repo was never attempted.
        expect(summary.checked).toBe(4)
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        // Both throttled rows still recorded that we asked, including the one that stopped
        // the run — without that the row keeps a null sort key and leads the queue forever.
        expect(written).toHaveLength(4)
        expect(written.filter((u) => Object.keys(u.patch).join() === "last_attempt_at")).toHaveLength(2)
    })

    it("keeps reporting errors through a total outage, so the failure stays visible", async () => {
        // THE regression that nearly shipped. `errors++` used to live in the
        // `patch === null` branch; once indeterminate results started returning a patch
        // (to record when we asked), that branch stopped firing — and a total network
        // outage would have reported errors 0 with rows "updated", i.e. the exact
        // invisible-failure shape the whole change exists to prevent.
        const { summary } = await runRefresh(deps({ results: Array(10).fill({ kind: "transient", status: null }) }))
        expect(summary.errors).toBe(10)
        expect(summary.updated).toBe(0)
        expect(summary.attempts_recorded).toBe(10)
    })

    it("still writes when every result is rate-limited", async () => {
        // Item A depends on this and nothing else pins it: when the breaker still aborted,
        // the attempt was recorded and then thrown away with the batch, so the row was
        // re-attempted from scratch forever. Anyone reverting that makes the whole attempt
        // mechanism inert with no other test failing.
        const apply = vi.fn()
        const { exitCode } = await runRefresh(
            deps({ results: Array(3).fill({ kind: "rate-limited", remaining: 0 }), apply }),
        )
        expect(exitCode).not.toBe(0)
        expect(apply).toHaveBeenCalledOnce()
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(written.every((u) => u.patch.last_attempt_at !== undefined)).toBe(true)
    })

    it("does not let a single rate limit stop the run", async () => {
        const limited = { kind: "rate-limited", remaining: 4999 } as StatsResult
        const { summary } = await runRefresh(deps({ results: [okResult(80), limited, ...Array(8).fill(okResult(5))] }))
        expect(summary.stopped_reason).toBeNull()
        expect(summary.checked).toBe(10)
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
            "blocked",
            "forbidden",
            "lethal_rows",
            "guards",
            "deaths_written",
            "deaths_capped",
            "deaths_7d",
            "death_budget",
            "death_budget_remaining",
            "death_budget_warn",
            "death_budget_exhausted",
            "tracked_total",
            "ok",
            "attempts_recorded",
            "thresholds",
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

/** `dying` repos already past the 24h window, so a 404 confirms them this run. */
const selectWithDying = (dying: number, total: number): RefreshDeps["select"] =>
    () =>
        Array.from({ length: total }, (_, i) =>
            staleRepo(i + 1, i < dying ? { missing_since: "2026-08-01T00:00:00.000Z" } : {}),
        )

describe("runRefresh: the lethal-rate guard", () => {
    const DEAD = "2026-08-01T00:00:00.000Z"
    const notFound = (): StatsResult => ({ kind: "not-found", remaining: 4990 })
    const blockedResult = (): StatsResult => ({ kind: "blocked", remaining: 4990, reason: "dmca" })

    /** `dying` repos already past the 24h window, so a 404 confirms them this run. */
    const selectWith = (dying: number, total: number): RefreshDeps["select"] =>
        () =>
            Array.from({ length: total }, (_, i) => staleRepo(i + 1, i < dying ? { missing_since: DEAD } : {}))

    it("refuses the deaths but still stamps the run, rather than discarding the batch", async () => {
        // The 50% breaker is no protection here: 20 deaths against 80 successes leaves the
        // success rate at 0.8, so the run would exit 0, green, having killed 20 live repos.
        //
        // Discarding the whole batch is NOT the answer either — that was the shape of the
        // first two wedges. The 80 healthy rows would keep stats_checked_at NULL, lead the
        // staleness ordering again next hour, and reproduce this run forever.
        const apply = vi.fn()
        const results = [...Array(20).fill(notFound()), ...Array(80).fill(okResult(80))]
        const { exitCode, summary } = await runRefresh(deps({ results, apply, select: selectWith(20, 100) }))

        expect(summary.guards).toContain("lethal-rate")
        expect(summary.guards).toContain("lethal-rate")
        expect(exitCode).not.toBe(0)

        const [written] = apply.mock.calls[0] as [{ id: number; patch: Record<string, unknown> }[]]
        expect(written).toHaveLength(100)
        // Not one death survives...
        expect(written.filter((u) => u.patch.gone_at != null || u.patch.missing_since != null)).toHaveLength(0)
        // ...and every row, including the refused ones, is stamped so the queue advances.
        expect(written.every((u) => typeof u.patch.stats_checked_at === "string")).toBe(true)
    })

    it("counts blocks toward the same guard, refusing on the run that starts a mass event", async () => {
        const apply = vi.fn()
        const results = [...Array(15).fill(blockedResult()), ...Array(85).fill(okResult(80))]
        const { exitCode } = await runRefresh(deps({ results, apply, select: selectWith(0, 100) }))
        expect(exitCode).not.toBe(0)
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(written.filter((u) => u.patch.missing_since != null)).toHaveLength(0)
    })

    it("counts rows, not events, so a block confirming in the same run is one death", async () => {
        // `gone + blocked` read five repos as ten, which both met MIN_LETHAL_COUNT and
        // cleared the rate on a small slice.
        const results = [...Array(5).fill(blockedResult()), ...Array(45).fill(okResult(80))]
        const { summary } = await runRefresh(deps({ results, select: selectWith(5, 50) }))
        expect(summary.gone).toBe(5)
        expect(summary.blocked).toBe(5)
        expect(summary.lethal_rows).toBe(5)
        expect(summary.guards).not.toContain("lethal-rate")
    })

    it("holds both thresholds exactly at the boundary", async () => {
        const trip = async (deaths: number, total: number) => {
            const results = [...Array(deaths).fill(notFound()), ...Array(total - deaths).fill(okResult(80))]
            const { summary } = await runRefresh(deps({ results, select: selectWith(deaths, total) }))
            return (summary.guards as string[]).includes("lethal-rate")
        }
        // Exactly 10% is not "more than 10%".
        expect(await trip(10, 100)).toBe(false)
        expect(await trip(11, 100)).toBe(true)
        // Exactly MIN_LETHAL_COUNT rows is enough, nine is not, however bad the rate.
        expect(await trip(9, 20)).toBe(false)
        expect(await trip(10, 20)).toBe(true)
    })

    it("lets an ordinary trickle of deaths through", async () => {
        // Repos really do die. A guard that blocks the normal case is worse than none.
        const apply = vi.fn()
        const results = [...Array(5).fill(notFound()), ...Array(95).fill(okResult(80))]
        const { exitCode, summary } = await runRefresh(deps({ results, apply, select: selectWith(5, 100) }))
        expect(summary.gone).toBe(5)
        expect(summary.stopped_reason).toBeNull()
        expect(exitCode).toBe(0)
        expect(apply).toHaveBeenCalledOnce()
    })

    it("does not trip on a tiny slice where one death is a large share", async () => {
        // `--limit 5` with one takedown is 20% and must still be allowed to write.
        const apply = vi.fn()
        const results = [notFound(), ...Array(4).fill(okResult(80))]
        const { exitCode } = await runRefresh(deps({ results, apply, select: selectWith(1, 5), limit: 5 }))
        expect(exitCode).toBe(0)
        expect(apply).toHaveBeenCalledOnce()
    })
})

describe("runRefresh: blocked repositories", () => {
    const blockedResult = (reason = "dmca"): StatsResult => ({ kind: "blocked", remaining: 4994, reason })

    it("sweeps past blocked repos instead of aborting the run", async () => {
        // The production wedge, reproduced: the staleness queue head was
        // [ok, 451 dmca, 403 tos]. The 403 aborted the loop as rate-limited, the 1/3
        // success rate tripped the breaker, nothing was written, so the three rows kept
        // stats_checked_at NULL and led the queue again next hour. 360 identical runs.
        const apply = vi.fn()
        const results = [okResult(80), blockedResult("dmca"), blockedResult("tos"), ...Array(7).fill(okResult(5))]
        const { exitCode, summary } = await runRefresh(deps({ results, apply }))

        expect(summary.stopped_reason).toBeNull()
        expect(summary.checked).toBe(10)
        expect(exitCode).toBe(0)
        expect(apply).toHaveBeenCalledOnce()
        const [updates] = apply.mock.calls[0] as [{ id: number }[]]
        expect(updates).toHaveLength(10)
    })

    it("does not let a permanent non-quota 403 at the head of the queue wedge the sweep", async () => {
        // The August 2026 outage, generalised. A repo-specific 403 (SAML, IP allow list,
        // PAT scope) used to read as rate-limited, which BREAKS the loop: one repo
        // attempted, zero ok, breaker trips, nothing written, the row keeps
        // stats_checked_at NULL and leads the queue again next hour. Forever.
        const apply = vi.fn()
        const results = [{ kind: "forbidden", remaining: 4993 } as StatsResult, ...Array(9).fill(okResult(80))]
        const { exitCode, summary } = await runRefresh(deps({ results, apply }))

        expect(summary.stopped_reason).toBeNull()
        expect(summary.checked).toBe(10)
        expect(exitCode).toBe(0)
        const [written] = apply.mock.calls[0] as [{ id: number; patch: Record<string, unknown> }[]]
        // The row must be stamped, or it leads the staleness ordering again next hour.
        expect(written.find((u) => u.id === 1)?.patch.stats_checked_at).toBeTruthy()
    })

    it("flags a slice that came back entirely forbidden, without discarding the checks", async () => {
        // Mass-forbidden is an infrastructure fault, so the run exits non-zero. It is not
        // a reason to throw the checks away: these rows are determinate answers, and an
        // unwritten row leads the staleness ordering again next hour, forever.
        const apply = vi.fn()
        const results = Array(10).fill({ kind: "forbidden", remaining: 4993 } as StatsResult)
        const { exitCode } = await runRefresh(deps({ results, apply }))
        expect(exitCode).not.toBe(0)
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(written.every((u) => typeof u.patch.stats_checked_at === "string")).toBe(true)
    })

    it("suppresses deaths the lethal guard alone would have allowed, when the breaker distrusts the run", async () => {
        // The reachable gap between the two guards: 9 deaths is under MIN_LETHAL_COUNT, so
        // the lethal guard passes, but only 40% of the slice answered ok, so the breaker
        // says the run is not to be trusted. "Not trusted" has to mean these 9 too.
        const apply = vi.fn()
        const results = [
            ...Array(9).fill({ kind: "not-found", remaining: 1 } as StatsResult),
            ...Array(51).fill({ kind: "forbidden", remaining: 1 } as StatsResult),
            ...Array(40).fill(okResult(80)),
        ]
        const { exitCode, summary } = await runRefresh(deps({ results, apply, select: selectWithDying(9, 100) }))

        expect(summary.guards).toContain("breaker")
        // The lethal guard itself did NOT fire — 9 is under MIN_LETHAL_COUNT. The breaker
        // is what suppressed these deaths, which is the whole point of the test.
        expect(summary.guards).not.toContain("lethal-rate")
        expect(summary.lethal_rows).toBe(9)
        expect(summary.deaths_written).toBe(0)
        expect(exitCode).not.toBe(0)
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(written).toHaveLength(100)
        expect(written.filter((u) => u.patch.gone_at != null || u.patch.missing_since != null)).toHaveLength(0)
    })

    it("reports what a tripped dry run would have written, with the deaths already stripped", async () => {
        // The runbook's --dry-run step reads these numbers; they must describe the write
        // that would actually happen, not the one the guard refused.
        const results = [...Array(20).fill({ kind: "not-found", remaining: 1 } as StatsResult), ...Array(80).fill(okResult(80))]
        const { summary } = await runRefresh(
            deps({ results, select: selectWithDying(20, 100), dryRun: true }),
        )
        expect(summary.guards).toContain("lethal-rate")
        // 80 ok rows insert history; the 20 neutralised rows contribute nothing.
        expect(summary.history_rows).toBe(80)
    })

    it("reports how many rows were stamped without being read", async () => {
        // `forbidden` writes stats_checked_at, so those rows count as covered while their
        // stars stay frozen. This number is the ONLY signal that is happening.
        const results = [...Array(7).fill(okResult(80)), ...Array(3).fill({ kind: "forbidden", remaining: 1 } as StatsResult)]
        const { summary } = await runRefresh(deps({ results }))
        expect(summary.forbidden).toBe(3)
        expect(summary.errors).toBe(0)
    })

    it("counts blocked repos separately from errors", async () => {
        const results = [...Array(8).fill(okResult(80)), blockedResult(), blockedResult()]
        const { summary } = await runRefresh(deps({ results }))
        expect(summary.blocked).toBe(2)
        expect(summary.errors).toBe(0)
    })

    it("stamps checked-at on a blocked repo so it stops leading the staleness order", async () => {
        const apply = vi.fn()
        const results = [...Array(9).fill(okResult(80)), blockedResult()]
        await runRefresh(deps({ results, apply }))
        const [written] = apply.mock.calls[0] as [{ id: number; patch: Record<string, unknown> }[]]
        // Keyed on the blocked repo's own id: asserting on the last written row instead
        // passes on the 9th ok repo even when the blocked one was dropped entirely.
        const blockedRow = written.find((u) => u.id === 10)
        expect(blockedRow?.patch.stats_checked_at).toBeTruthy()
    })

    it("still trips the breaker when a whole slice comes back blocked", async () => {
        // A mass block is indistinguishable from an infrastructure fault, so none of it is
        // trusted enough to record a death from. The CHECKS are still written: refusing
        // them would leave every row unstamped and first in line next hour, forever.
        const apply = vi.fn()
        const { exitCode } = await runRefresh(deps({ results: Array(10).fill(blockedResult()), apply }))
        expect(exitCode).not.toBe(0)
        const [written] = apply.mock.calls[0] as [{ patch: Record<string, unknown> }[]]
        expect(written).toHaveLength(10)
        expect(written.filter((u) => u.patch.missing_since != null || u.patch.gone_at != null)).toHaveLength(0)
        expect(written.every((u) => typeof u.patch.stats_checked_at === "string")).toBe(true)
    })
})

/* ── The multi-run harness ───────────────────────────────────────── */

/**
 * Every wedge this pipeline has shipped passed its single-run test and failed across
 * consecutive runs: a 403 read as `rate-limited`, a 451 read as `transient`, and a lethal
 * guard that discarded its whole batch. All three left rows unstamped, and an unstamped
 * row leads `SELECT_STALE_SQL`'s ordering again next hour, reproducing the run forever.
 *
 * So the property worth testing is not what one sweep returns — it is that repeated sweeps
 * make progress. This runs N hourly sweeps against a stateful store that mimics the real
 * selection order, and reports which rows were ever stamped.
 */
interface FakeRow {
    id: number
    stats_checked_at: string | null
    missing_since: string | null
    gone_at: string | null
    last_attempt_at: string | null
}

async function sweepRepeatedly(opts: {
    rows: number
    runs: number
    slice: number
    /**
     * Hours between sweeps. The default of 1 matches production, but nothing run at 1h can
     * ever reach GONE_CONFIRM_MS (24h) or GONE_RECHECK_OFFSET (7d) — so any assertion
     * about `gone_at` is vacuously true unless this is raised.
     */
    hoursPerRun?: number
    respond: (id: number, run: number) => StatsResult
}): Promise<{ rows: FakeRow[]; exitCodes: number[]; readEver: number }> {
    const hours = opts.hoursPerRun ?? 1
    const rows: FakeRow[] = Array.from({ length: opts.rows }, (_, i) => ({
        id: i + 1,
        stats_checked_at: null,
        missing_since: null,
        gone_at: null,
        last_attempt_at: null,
    }))
    const everRead = new Set<number>()
    const exitCodes: number[] = []

    for (let run = 0; run < opts.runs; run++) {
        const nowIso = new Date(BASE_MS + run * hours * 3_600_000).toISOString()
        const weekAgo = Date.parse(nowIso) - 7 * 86_400_000
        let next = 0
        // Mirrors SELECT_STALE_SQL: goned rows demoted to weekly, never-checked first,
        // then oldest check, then id — so an unstamped row is permanently first in line.
        const selected = rows
            .filter((r) => r.gone_at === null || Date.parse(r.stats_checked_at ?? "") < weekAgo)
            // Mirrors SELECT_STALE_SQL: last TOUCHED ascending, so a merely-attempted row
            // moves to the back while still counting as unread.
            .sort((a, b) => touchedAt(a).localeCompare(touchedAt(b)) || a.id - b.id)
            .slice(0, opts.slice)

        const { exitCode } = await runRefresh({
            select: () => selected.map((r) => staleRepo(r.id, { missing_since: r.missing_since, gone_at: r.gone_at })),
            fetchStats: async () => opts.respond(selected[next++].id, run),
            latest: () => null,
            apply: (updates) => {
                for (const u of updates) {
                    const row = rows.find((r) => r.id === u.id)
                    if (!row) continue
                    for (const [k, v] of Object.entries(u.patch)) {
                        if (k in row) (row as unknown as Record<string, unknown>)[k] = v
                    }
                    // READ, not merely asked. An attempt must never satisfy this.
                    if (u.patch.stats_checked_at != null) everRead.add(u.id)
                }
                return { rowsUpdated: updates.length, historyInserted: 0, historyTouched: 0 }
            },
            backup: () => {},
            now: () => nowIso,
            total: opts.rows,
            deadlineMs: 3_600_000,
            coverage: () => ({ coverage_checked: 0, coverage_total: opts.rows }),
            historyRowsTotal: () => 0,
            deathWindow: () => ({ recent: 0, population: 10_000 }),
            delayMs: 0,
            limit: opts.slice,
        })
        exitCodes.push(exitCode)
    }
    return { rows, exitCodes, readEver: everRead.size }
}

/** When a row was last touched at all — the real ORDER BY, in JS. */
function touchedAt(r: FakeRow): string {
    return (r.stats_checked_at ?? "") > (r.last_attempt_at ?? "") ? (r.stats_checked_at ?? "") : (r.last_attempt_at ?? "")
}

describe("runRefresh across consecutive sweeps", () => {
    it("eventually stamps every row even when one repo permanently refuses", async () => {
        // A repo the token can never read must not pin the head of the queue forever.
        const { readEver } = await sweepRepeatedly({
            rows: 30,
            runs: 3,
            slice: 10,
            respond: (id) => (id === 1 ? { kind: "forbidden", remaining: 9 } : okResult(80)),
        })
        expect(readEver).toBe(30)
    })

    it("does not let a chronically throttled repo freeze the corpus", async () => {
        // The last surviving route to the original outage. A repo permanently answering
        // rate-limited sat at the head of the staleness order; the run broke on it at
        // position 1, the breaker discarded everything, and the row kept a null sort key —
        // so the identical one-fetch run repeated every hour, forever, reading nothing.
        const { readEver, rows } = await sweepRepeatedly({
            rows: 40,
            runs: 4,
            slice: 10,
            respond: (id) => (id === 1 ? { kind: "rate-limited", remaining: 0 } : okResult(80)),
        })
        // Every OTHER row gets genuinely read...
        expect(readEver).toBe(39)
        // ...while the bad row is honestly recorded as attempted and never read, so
        // coverage keeps telling the truth about it instead of counting it as covered.
        const bad = rows.find((r) => r.id === 1)
        expect(bad?.last_attempt_at).not.toBeNull()
        expect(bad?.stats_checked_at).toBeNull()
    })

    it("keeps making progress while the lethal guard is refusing deaths", async () => {
        // The exact scenario that wedged: a middlebox takes out 11 repos of a 100-row
        // slice. The guard must refuse those deaths WITHOUT discarding the 89 healthy
        // rows, or nothing is ever stamped and the run repeats byte-for-byte forever.
        const { readEver, rows, exitCodes } = await sweepRepeatedly({
            rows: 100,
            runs: 3,
            slice: 100,
            respond: (id) => (id <= 11 ? { kind: "blocked", remaining: 9, reason: "dmca" } : okResult(80)),
        })
        expect(exitCodes[0]).not.toBe(0)
        expect(readEver).toBe(100)
        // The guard is still doing its job: not one of the 11 was marked for death.
        expect(rows.filter((r) => r.missing_since !== null || r.gone_at !== null)).toHaveLength(0)
    })

    it("re-refuses the same deaths on every later run, rather than letting them through", async () => {
        // Merely DROPPING the lethal rows would leave them unstamped and therefore first
        // in line next hour, where 11 deaths in a full slice is under the threshold and
        // sails through. Stamping them sends them to the back instead.
        //
        // 30h per sweep on purpose: at the default 1h no run is ever 24h after another, so
        // `gone_at` is unreachable and this assertion would hold whatever the code did.
        const { rows } = await sweepRepeatedly({
            rows: 100,
            runs: 6,
            slice: 100,
            hoursPerRun: 30,
            respond: (id) => (id <= 11 ? { kind: "blocked", remaining: 9, reason: "dmca" } : okResult(80)),
        })
        expect(rows.filter((r) => r.gone_at !== null || r.missing_since !== null)).toHaveLength(0)
    })

    it("does record the deaths once the guard is not tripping", async () => {
        // The mirror of the test above, and what makes it meaningful: below the threshold
        // the same responses DO walk a repo through the 24h confirmation to gone_at.
        const { rows } = await sweepRepeatedly({
            rows: 100,
            runs: 3,
            slice: 100,
            hoursPerRun: 30,
            respond: (id) => (id <= 5 ? { kind: "blocked", remaining: 9, reason: "dmca" } : okResult(80)),
        })
        expect(rows.filter((r) => r.gone_at !== null)).toHaveLength(5)
    })
})

/* ── The rolling death budget ────────────────────────────────────── */

describe("runRefresh: the cumulative death budget", () => {
    const DEAD = "2026-08-01T00:00:00.000Z"
    const notFound = (): StatsResult => ({ kind: "not-found", remaining: 4990 })
    /** population 10_000 → warn budget 200, refuse budget 300. */
    const win = (recent: number): RefreshDeps["deathWindow"] => () => ({ recent, population: 10_000 })
    /** `dying` repos past the 24h window, in a slice big enough not to trip the per-run guard. */
    const dying = (n: number, total: number): RefreshDeps["select"] =>
        () => Array.from({ length: total }, (_, i) => staleRepo(i + 1, i < n ? { missing_since: DEAD } : {}))
    const runWith = (deaths: number, total: number, recent: number) =>
        runRefresh(
            deps({
                results: [...Array(deaths).fill(notFound()), ...Array(total - deaths).fill(okResult(80))],
                select: dying(deaths, total),
                deathWindow: win(recent),
            }),
        )

    it("warns but writes every death while inside the refuse budget", async () => {
        const { summary, exitCode } = await runWith(10, 400, 195)
        expect(summary.deaths_written).toBe(10)
        expect(summary.deaths_capped).toBe(0)
        expect(summary.guards).toContain("cumulative-warn")
        expect(summary.guards).not.toContain("cumulative-cap")
        // Loud, but the deaths land: metering beats blocking, or the catalog keeps
        // publishing repos that are genuinely dead.
        expect(exitCode).not.toBe(0)
    })

    it("caps at the remaining budget rather than refusing outright", async () => {
        // 295 already spent of 300, so exactly 5 more may land and the other 15 are held.
        const { summary } = await runWith(20, 400, 295)
        expect(summary.death_budget).toBe(300)
        expect(summary.death_budget_remaining).toBe(5)
        expect(summary.deaths_written).toBe(5)
        expect(summary.deaths_capped).toBe(15)
        expect(summary.guards).toContain("cumulative-cap")
    })

    it("does not fire on a quiet run just because the budget is spent", async () => {
        // Otherwise every run for a whole window exits non-zero having refused nothing,
        // which is precisely how an exit code stops meaning anything.
        const { summary, exitCode } = await runWith(0, 400, 900)
        expect(summary.death_budget_exhausted).toBe(true)
        expect(summary.guards).toEqual([])
        expect(exitCode).toBe(0)
    })

    it("writes the deaths it is most confident about first", async () => {
        // Ordering by id alone is a fixed priority, not a queue: under saturation the
        // low-id cohort wins the budget every run and high ids never die at all. Oldest
        // missing_since drains, because a row deferred now outranks tomorrow's arrivals.
        const apply = vi.fn()
        // Padded with healthy repos so the breaker stays quiet: an all-404 slice is
        // distrusted wholesale, and then there is nothing left for the cap to order.
        // All three at least 24h before the run clock (2026-08-03T12:00Z), or they are not
        // even eligible to die and the cap never sees more than one candidate — which is
        // how this test passed while ordering by id alone.
        const select: RefreshDeps["select"] = () => [
            staleRepo(1, { missing_since: "2026-08-01T00:00:00.000Z" }),
            staleRepo(2, { missing_since: "2026-07-28T00:00:00.000Z" }), // longest missing
            staleRepo(3, { missing_since: "2026-07-30T00:00:00.000Z" }),
            ...Array.from({ length: 17 }, (_, i) => staleRepo(i + 4)),
        ]
        await runRefresh(
            deps({
                results: [...Array(3).fill(notFound()), ...Array(17).fill(okResult(80))],
                select,
                apply,
                deathWindow: win(299),
            }),
        )
        const [written] = apply.mock.calls[0] as [{ id: number; patch: Record<string, unknown> }[]]
        const died = written.filter((u) => u.patch.gone_at != null).map((u) => u.id)
        expect(died).toEqual([2])
    })

    it("holds the refuse floor when the corpus is small", async () => {
        // A pure rate would hand a 2,000-repo corpus a 60-row weekly budget.
        const { summary } = await runRefresh(
            deps({
                results: [notFound(), ...Array(399).fill(okResult(80))],
                select: dying(1, 400),
                deathWindow: () => ({ recent: 0, population: 2_000 }),
            }),
        )
        expect(summary.death_budget).toBe(200)
    })
})
