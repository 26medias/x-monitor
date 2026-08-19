// src/tests/migrate-to-sqlite.test.ts
import { describe, it, expect } from "vitest"
import type { DatabaseSync } from "node:sqlite"
import { CSV_HEADER } from "../csv.ts"
import { openDb, SCHEMA_VERSION } from "../db.ts"
import { REPOS_SCHEMA, rowToRecord, type RepoRow } from "../schema-sql.ts"
import { importCsv, verifyImport } from "../migrate-to-sqlite.ts"

const NOW = "2026-08-02T12:00:00.000Z"

/** A migrated, empty database. The schema is created exactly once, here or by the CLI. */
function freshDb(): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    return db
}

const row = (url: string, stars = "10") => `a,b,${url},${stars},1,"d",Code,Other,Library,TS,Linux,Generic,false`

describe("REPOS_SCHEMA", () => {
    it("stamps the schema version the other openers assert", () => {
        const db = freshDb()
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: SCHEMA_VERSION })
    })

    it("rejects a description containing a newline", () => {
        // awesome/data.ts splits the CSV on "\n" before parsing, so one newline in an
        // LLM-written description corrupts every row after it.
        const db = freshDb()
        expect(() =>
            db
                .prepare("INSERT INTO repos (repo_author, repo_name, repo_url, description, created_at) VALUES (?,?,?,?,?)")
                .run("a", "b", "https://github.com/a/b", "one\ntwo", NOW),
        ).toThrow()
    })

    it("rejects a non-integer stars value bound as text", () => {
        const db = freshDb()
        expect(() =>
            db
                .prepare("INSERT INTO repos (repo_author, repo_name, repo_url, stars, created_at) VALUES (?,?,?,?,?)")
                .run("a", "b", "https://github.com/a/b", "", NOW),
        ).toThrow()
    })
})

describe("rowToRecord", () => {
    it("renders NULL stars as an empty field and drops the phase-2 columns", () => {
        const dbRow: RepoRow = {
            id: 1,
            repo_author: "a",
            repo_name: "b",
            repo_url: "https://github.com/a/b",
            stars: null,
            postid: "1",
            description: "d",
            domain: "Code",
            subdomain: "Other",
            repo_type: "Library",
            language: "TS",
            platforms: "Linux",
            targets: "Generic",
            is_resource_list: "false",
            created_at: NOW,
            forks: 3,
            pushed_at: NOW,
            archived: "false",
            stats_checked_at: NOW,
            missing_since: null,
            gone_at: null,
            last_attempt_at: null,
        }
        const rec = rowToRecord(dbRow)
        expect(rec.stars).toBe("")
        expect(Object.keys(rec)).toHaveLength(13)
        expect(rec).not.toHaveProperty("forks")
        expect(rowToRecord({ ...dbRow, stars: 42 }).stars).toBe("42")
    })
})

describe("importCsv", () => {
    it("imports every row and verifies by field value", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\n${row("https://github.com/a/b")}\n${row("https://github.com/c/d")}\n`
        expect(importCsv(db, csv, NOW)).toBe(2)
        expect(verifyImport(db, csv)).toMatchObject({ ok: true, rows: 2 })
    })

    it("imports a legacy short row, storing its empty stars as NULL", () => {
        const db = freshDb()
        // Binding "" into the INTEGER column throws CHECK constraint failed — the 8 legacy
        // rows all look like this, so the conversion is what makes the migration possible.
        const csv = `${CSV_HEADER}\na,b,https://github.com/a/b,,1,"d",Code,Other,Library,TS\n`
        importCsv(db, csv, NOW)
        expect(db.prepare("SELECT stars FROM repos").get()).toMatchObject({ stars: null })
        expect(verifyImport(db, csv)).toMatchObject({ ok: true, mismatches: [] })
    })

    it("preserves a description containing commas and quotes", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\na,b,https://github.com/a/b,10,1,"x, ""y"" z",Code,Other,Library,TS,Linux,Generic,false\n`
        importCsv(db, csv, NOW)
        expect(db.prepare("SELECT description d FROM repos").get()).toMatchObject({ d: 'x, "y" z' })
        expect(verifyImport(db, csv).ok).toBe(true)
    })

    it("refuses to import into a non-empty table", () => {
        const db = freshDb()
        importCsv(db, `${CSV_HEADER}\n${row("https://github.com/a/b")}\n`, NOW)
        // Catches a double-run, and a DB that discover created first.
        expect(() => importCsv(db, `${CSV_HEADER}\n${row("https://github.com/c/d")}\n`, NOW)).toThrow(/not empty/i)
    })

    it("rejects a non-numeric stars value instead of storing NULL", () => {
        // Value must contain no comma, or it would split into extra CSV fields and the
        // resulting error would be about field count, not stars.
        const db = freshDb()
        // Number("abc") is NaN, and binding NaN is silently stored as NULL — so this must
        // be rejected explicitly rather than left to the CHECK constraint.
        expect(() => importCsv(db, `${CSV_HEADER}\n${row("https://github.com/a/b", "abc")}\n`, NOW)).toThrow(/stars/i)
    })

    it("refuses duplicate URLs differing only by case", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\n${row("https://github.com/A/b")}\n${row("https://github.com/a/B")}\n`
        expect(() => importCsv(db, csv, NOW)).toThrow()
    })

    it("leaves the table empty when any row fails", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\n${row("https://github.com/a/b")}\n${row("https://github.com/c/d", "abc")}\n`
        expect(() => importCsv(db, csv, NOW)).toThrow()
        expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 0 })
    })

    it("stamps created_at with the supplied timestamp and leaves phase-2 columns NULL", () => {
        const db = freshDb()
        importCsv(db, `${CSV_HEADER}\n${row("https://github.com/a/b")}\n`, NOW)
        expect(db.prepare("SELECT created_at, forks, gone_at FROM repos").get()).toMatchObject({
            created_at: NOW,
            forks: null,
            gone_at: null,
        })
    })

    it("preserves file order in the surrogate key", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\n${row("https://github.com/a/1")}\n${row("https://github.com/a/2")}\n${row("https://github.com/a/3")}\n`
        importCsv(db, csv, NOW)
        expect(db.prepare("SELECT repo_url FROM repos ORDER BY id").all().map((r) => (r as { repo_url: string }).repo_url)).toEqual([
            "https://github.com/a/1",
            "https://github.com/a/2",
            "https://github.com/a/3",
        ])
    })
})

describe("verifyImport", () => {
    it("reports a field mismatch instead of passing on row count alone", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\n${row("https://github.com/a/b")}\n`
        importCsv(db, csv, NOW)
        db.prepare("UPDATE repos SET description = 'tampered'").run()
        const v = verifyImport(db, csv)
        expect(v.ok).toBe(false)
        expect(v.mismatches[0]).toMatch(/description/)
    })

    it("reports a row-count mismatch", () => {
        const db = freshDb()
        const csv = `${CSV_HEADER}\n${row("https://github.com/a/b")}\n${row("https://github.com/c/d")}\n`
        importCsv(db, csv, NOW)
        db.prepare("DELETE FROM repos WHERE repo_url = 'https://github.com/c/d'").run()
        const v = verifyImport(db, csv)
        expect(v.ok).toBe(false)
        expect(v.rows).toBe(1)
        expect(v.mismatches.join(" ")).toMatch(/count/i)
    })
})
