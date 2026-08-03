// src/tests/stats-patch.test.ts
import { describe, it, expect } from "vitest"
import type { RepoStats, StatsResult } from "../gh-stats.ts"
import type { HistoryRow } from "../schema-sql.ts"
import { GITHUB_OWNED, historyAction, patchFor, type RepoStateForPatch } from "../stats-patch.ts"

const NOW = "2026-08-03T12:00:00.000Z"

const row = (over: Partial<RepoStateForPatch> = {}): RepoStateForPatch => ({
    id: 1,
    missing_since: null,
    gone_at: null,
    language: "",
    ...over,
})

const hist = (over: Partial<HistoryRow> = {}): HistoryRow => ({
    id: 7,
    repo_id: 1,
    first_seen_at: "2026-08-01T00:00:00.000Z",
    last_seen_at: "2026-08-02T00:00:00.000Z",
    stars: null,
    forks: null,
    ...over,
})

const ok = (stars = 80, forks = 4): StatsResult => ({
    kind: "ok",
    remaining: 100,
    stats: {
        fullName: "a/b",
        stars,
        forks,
        language: "TS",
        pushedAt: "2026-08-01T00:00:00Z",
        archived: false,
    },
})

describe("patchFor", () => {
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
        // Stamped so the >=24h window falls out of staleness ordering for free.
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
        const r = ok()
        ;(r as { stats: RepoStats }).stats.language = null
        expect(patchFor(row({ language: "Rust" }), r, NOW)!.language).toBeUndefined()
    })

    it("stores the GitHub-owned stats from a confirmed 200", () => {
        // `archived` is TEXT in the schema and follows is_resource_list's 'true'/'false'
        // convention; a bound boolean would throw on bind.
        expect(patchFor(row(), ok(80, 4), NOW)).toMatchObject({
            stars: 80,
            forks: 4,
            pushed_at: "2026-08-01T00:00:00Z",
            archived: "false",
            language: "TS",
            stats_checked_at: NOW,
        })
    })

    it("keeps the original gone_at on later 404s instead of walking it forward", () => {
        // The 7-day re-check of a goned repo must not keep restamping the date it died.
        const p = patchFor(
            row({ missing_since: "2026-07-01T00:00:00.000Z", gone_at: "2026-07-02T00:00:00.000Z" }),
            { kind: "not-found", remaining: 1 },
            NOW,
        )!
        expect(p.gone_at).toBeUndefined()
        expect(p.stats_checked_at).toBe(NOW)
    })

    it("does not confirm a repo gone from an unparseable missing_since", () => {
        // Garbage in the column must not be read as "long ago"; leave the row alone.
        const p = patchFor(row({ missing_since: "not-a-date" }), { kind: "not-found", remaining: 1 }, NOW)!
        expect(p.gone_at).toBeUndefined()
    })

    it("declares exactly the columns the refresher owns", () => {
        expect([...GITHUB_OWNED]).toEqual([
            "stars",
            "forks",
            "pushed_at",
            "archived",
            "language",
            "stats_checked_at",
            "missing_since",
            "gone_at",
        ])
    })
})

describe("historyAction", () => {
    it("inserts the first history row, touches an unchanged one, inserts on change", () => {
        expect(historyAction(null, { stars: 80, forks: 4 })).toMatchObject({ kind: "insert" })
        expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 80, forks: 4 })).toMatchObject({ kind: "touch" })
        expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 81, forks: 4 })).toMatchObject({ kind: "insert" })
        expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 80, forks: 5 })).toMatchObject({ kind: "insert" })
    })

    it("touches by the history row's own id, not by repo_id", () => {
        // UPDATE ... WHERE id = <repo_id> is a silent changes:0, so this cannot be
        // caught downstream by an error.
        const latest = hist({ id: 7, repo_id: 42, stars: 80, forks: 4 })
        expect(historyAction(latest, { stars: 80, forks: 4 })).toEqual({ kind: "touch", id: 7 })
    })

    it("carries the new values on an insert", () => {
        expect(historyAction(hist({ stars: 80, forks: 4 }), { stars: 81, forks: 9 })).toEqual({
            kind: "insert",
            stars: 81,
            forks: 9,
        })
    })
})
