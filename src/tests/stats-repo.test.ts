// src/tests/stats-repo.test.ts
import { describe, it, expect } from "vitest"
import type { DatabaseSync } from "node:sqlite"
import { openDb } from "../db.ts"
import { HISTORY_TABLE, REPOS_SCHEMA } from "../schema-sql.ts"
import { applyUpdates, latestHistory, readDeathWindow, selectStaleRepos } from "../stats-repo.ts"

const NOW = "2026-08-03T12:00:00.000Z"

/** Only the columns selection actually reads; everything else takes its schema default. */
interface SeedRepo {
    id: number
    stats_checked_at?: string | null
    missing_since?: string | null
    gone_at?: string | null
    last_attempt_at?: string | null
    language?: string
}

/** A v2 in-memory store seeded with `rows`. Never touches data/repos.sqlite. */
function dbWith(rows: SeedRepo[]): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    const stmt = db.prepare(`
        INSERT INTO repos (id, repo_author, repo_name, repo_url, language, created_at, stats_checked_at, missing_since, gone_at, last_attempt_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const r of rows) {
        stmt.run(
            r.id,
            "a",
            `r${r.id}`,
            `https://github.com/a/r${r.id}`,
            r.language ?? "TS",
            NOW,
            r.stats_checked_at ?? null,
            r.missing_since ?? null,
            r.gone_at ?? null,
            r.last_attempt_at ?? null,
        )
    }
    return db
}

describe("selectStaleRepos", () => {
    it("selects never-checked rows before checked ones, oldest first", () => {
        const db = dbWith([
            { id: 1, stats_checked_at: "2026-08-01T00:00:00.000Z" },
            { id: 2, stats_checked_at: null },
            { id: 3, stats_checked_at: "2026-07-01T00:00:00.000Z" },
        ])
        expect(selectStaleRepos(db, 3, NOW).map((r) => r.id)).toEqual([2, 3, 1])
    })

    it("orders by when a row was last TOUCHED, read or merely attempted", () => {
        // A failed attempt has to move the row, or it leads the queue forever. Ordering by
        // COALESCE(stats_checked_at, last_attempt_at) is not enough: for a row that was ever
        // read, the non-null stats_checked_at hides last_attempt_at completely, so a repo
        // that succeeded once and then fails permanently sits at the head on EVERY run.
        const db = dbWith([
            { id: 1, stats_checked_at: null, last_attempt_at: null },
            { id: 2, stats_checked_at: null, last_attempt_at: "2026-08-19T12:00:00.000Z" },
            { id: 3, stats_checked_at: "2026-08-01T00:00:00.000Z", last_attempt_at: null },
            { id: 4, stats_checked_at: "2026-08-01T00:00:00.000Z", last_attempt_at: "2026-08-19T12:00:00.000Z" },
            { id: 5, stats_checked_at: "2026-08-19T11:00:00.000Z", last_attempt_at: null },
        ])
        // never touched, then the genuinely stalest read, then by most recent touch.
        expect(selectStaleRepos(db, 5, NOW).map((r) => r.id)).toEqual([1, 3, 5, 2, 4])
    })

    it("does not let a recent attempt hide a genuinely stale read", () => {
        // The mirror of the above: attempting a row must not make it look freshly READ.
        // Only stats_checked_at means "we have the data", and coverage counts that alone.
        const db = dbWith([
            { id: 1, stats_checked_at: "2026-08-01T00:00:00.000Z", last_attempt_at: "2026-08-19T12:00:00.000Z" },
            { id: 2, stats_checked_at: "2026-08-02T00:00:00.000Z", last_attempt_at: null },
        ])
        // id 1 was touched more recently, so it yields to id 2 — but its stats_checked_at is
        // still 2026-08-01, so coverage still reports it as unread.
        expect(selectStaleRepos(db, 2, NOW).map((r) => r.id)).toEqual([2, 1])
    })

    it("demotes goned repos to weekly rather than excluding them", () => {
        // Excluding them would make resurrection unreachable: no selection -> no 200 -> gone forever.
        const db = dbWith([
            { id: 1, gone_at: "2026-07-01T00:00:00.000Z", stats_checked_at: "2026-08-03T11:00:00.000Z" }, // checked an hour ago
            { id: 2, gone_at: "2026-07-01T00:00:00.000Z", stats_checked_at: "2026-07-20T00:00:00.000Z" }, // 14 days ago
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

    it("honours the limit and returns what patchFor needs to decide", () => {
        const db = dbWith([
            { id: 1, stats_checked_at: "2026-07-01T00:00:00.000Z", missing_since: "2026-07-02T00:00:00.000Z" },
            { id: 2, stats_checked_at: null },
        ])
        const rows = selectStaleRepos(db, 1, NOW)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({
            id: 2,
            repo_author: "a",
            repo_name: "r2",
            missing_since: null,
            gone_at: null,
            language: "TS",
        })
    })
})

describe("latestHistory", () => {
    it("returns null for a repo with no history", () => {
        expect(latestHistory(dbWith([{ id: 1 }]), 1)).toBeNull()
    })

    it("returns the newest interval, and only for the repo asked about", () => {
        const db = dbWith([{ id: 1 }, { id: 2 }])
        // An empty patch is legal: the caller may have history to record and nothing to update.
        applyUpdates(db, [{ id: 1, patch: {}, history: { kind: "insert", stars: 80, forks: 4 } }], "2026-08-01T00:00:00.000Z")
        applyUpdates(
            db,
            [
                { id: 1, patch: {}, history: { kind: "insert", stars: 81, forks: 4 } },
                { id: 2, patch: {}, history: { kind: "insert", stars: 7, forks: 0 } },
            ],
            NOW,
        )
        expect(latestHistory(db, 1)).toMatchObject({ repo_id: 1, stars: 81, forks: 4, first_seen_at: NOW })
        expect(latestHistory(db, 2)).toMatchObject({ repo_id: 2, stars: 7, forks: 0 })
    })
})

describe("applyUpdates", () => {
    it("applies every update and history row in a single transaction", () => {
        const db = dbWith([{ id: 1 }, { id: 2 }])
        const out = applyUpdates(
            db,
            [
                { id: 1, patch: { stars: 80, stats_checked_at: NOW }, history: { kind: "insert", stars: 80, forks: 4 } },
                { id: 2, patch: { stars: 5, stats_checked_at: NOW }, history: { kind: "none" } },
            ],
            NOW,
        )
        expect(out).toMatchObject({ rowsUpdated: 2, historyInserted: 1 })
        expect(db.prepare("SELECT stars FROM repos WHERE id=1").get()).toMatchObject({ stars: 80 })
    })

    it("extends last_seen_at without inserting when the value is unchanged", () => {
        const db = dbWith([{ id: 1 }])
        applyUpdates(
            db,
            [{ id: 1, patch: { stats_checked_at: NOW }, history: { kind: "insert", stars: 80, forks: 4 } }],
            "2026-08-01T00:00:00.000Z",
        )
        const before = db.prepare(`SELECT id, first_seen_at FROM ${HISTORY_TABLE}`).get() as unknown as {
            id: number
            first_seen_at: string
        }
        applyUpdates(db, [{ id: 1, patch: { stats_checked_at: NOW }, history: { kind: "touch", id: before.id } }], NOW)
        const after = db.prepare(`SELECT count(*) c, first_seen_at, last_seen_at FROM ${HISTORY_TABLE}`).get()
        // One row per actual change; the interval widens instead.
        expect(after).toMatchObject({ c: 1, first_seen_at: before.first_seen_at, last_seen_at: NOW })
    })

    it("clears a column when the patch holds an explicit null", () => {
        // `missing_since: null` is the resurrection path; an implementation that skipped
        // nullish values would leave a wrongly-goned repo dead forever.
        const db = dbWith([{ id: 1, missing_since: "2026-07-01T00:00:00.000Z", gone_at: "2026-07-02T00:00:00.000Z" }])
        applyUpdates(db, [{ id: 1, patch: { missing_since: null, gone_at: null }, history: { kind: "none" } }], NOW)
        expect(db.prepare("SELECT missing_since, gone_at FROM repos WHERE id=1").get()).toMatchObject({
            missing_since: null,
            gone_at: null,
        })
    })

    it("writes nothing at all when one update in the batch is invalid", () => {
        const db = dbWith([{ id: 1 }])
        expect(() =>
            applyUpdates(
                db,
                [
                    { id: 1, patch: { stars: 80 }, history: { kind: "none" } },
                    { id: 999999, patch: { stars: 1 }, history: { kind: "insert", stars: 1, forks: 0 } },
                ],
                NOW,
            ),
        ).toThrow()
        // Asserting "not 80" would also pass if the row vanished; assert the seeded value survived.
        expect(db.prepare("SELECT stars FROM repos WHERE id=1").get()).toMatchObject({ stars: null })
        expect(db.prepare(`SELECT count(*) c FROM ${HISTORY_TABLE}`).get()).toMatchObject({ c: 0 })
    })
})

describe("readDeathWindow", () => {
    const NOW_ISO = "2026-08-19T12:00:00.000Z"

    it("counts deaths inside the window, and a population that includes them", () => {
        // The denominator counts live rows PLUS deaths inside the window. A live-only
        // denominator shrinks as the numerator grows, so the budget loosens in proportion
        // to how badly it is already failing; a frozen count(*) never shrinks, so a corpus
        // half consumed by a runaway is protected at twice the stated rate.
        const db = dbWith([
            { id: 1 },
            { id: 2 },
            { id: 3, gone_at: "2026-08-18T00:00:00.000Z" },
            { id: 4, gone_at: "2026-08-17T00:00:00.000Z" },
            { id: 5, gone_at: "2026-07-01T00:00:00.000Z" },
        ])
        expect(readDeathWindow(db, NOW_ISO, "-7 days")).toEqual({ recent: 2, population: 4 })
    })

    it("uses ISO_OFFSET_SQL, so a death just outside the window stays outside", () => {
        // datetime() renders "2026-08-12 12:00:00", and since 'T' sorts after ' ', every
        // ISO timestamp on that date compares greater — a death six hours too old would be
        // counted as inside, inflating the spend and suppressing legitimate deaths.
        const db = dbWith([{ id: 1, gone_at: "2026-08-12T06:00:00.000Z" }])
        expect(readDeathWindow(db, NOW_ISO, "-7 days").recent).toBe(0)
        const inside = dbWith([{ id: 1, gone_at: "2026-08-12T18:00:00.000Z" }])
        expect(readDeathWindow(inside, NOW_ISO, "-7 days").recent).toBe(1)
    })
})
