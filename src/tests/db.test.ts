// src/tests/db.test.ts
import { describe, it, expect } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDb, tx, assertNodeVersion, SCHEMA_VERSION, DB_PATH, ISO_OFFSET_SQL, migrationFor } from "../db.ts"
import { HISTORY_TABLE, REPOS_SCHEMA } from "../schema-sql.ts"

const NOW = "2026-08-03T12:00:00.000Z"

function tmp(): string {
    return mkdtempSync(join(tmpdir(), "db-"))
}

/** A file database stamped with `version` and nothing else, reopened through `openDb`. */
function openDbAtVersion(version: number): DatabaseSync {
    const f = join(tmp(), "x.sqlite")
    const created = openDb(f, { create: true })
    created.exec(`PRAGMA user_version = ${version}`)
    created.close()
    return openDb(f)
}

/** A file database carrying the current schema, reopened through `openDb`. */
function migratedDb(): DatabaseSync {
    const f = join(tmp(), "x.sqlite")
    const created = openDb(f, { create: true })
    created.exec(REPOS_SCHEMA)
    created.close()
    return openDb(f)
}

describe("openDb", () => {
    it("refuses a database that has not been migrated", () => {
        const f = join(mkdtempSync(join(tmpdir(), "db-")), "x.sqlite")
        const raw = new DatabaseSync(f)
        raw.exec("CREATE TABLE t (a)")
        raw.close()
        expect(() => openDb(f)).toThrow(/user_version|migrat/i)
    })

    it("names the missing file rather than reporting a version mismatch", () => {
        expect(() => openDb(join(tmpdir(), "definitely-absent.sqlite"))).toThrow(/not found|migrate/i)
    })

    it("sets WAL, synchronous=FULL and a non-zero busy_timeout on a file database", () => {
        // Must be a FILE db: :memory: silently ignores journal_mode=WAL and reports "memory".
        const f = join(mkdtempSync(join(tmpdir(), "db-")), "x.sqlite")
        const db = openDb(f, { create: true })
        expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" })
        expect(db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 2 })
        // busy_timeout is per-connection and defaults to 0 — readers and the export need it too.
        expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 })
    })

    it("opens a migrated database and exposes the expected constants", () => {
        const f = join(tmp(), "x.sqlite")
        const created = openDb(f, { create: true })
        created.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        created.close()
        const db = openDb(f)
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: SCHEMA_VERSION })
        db.close()
        expect(DB_PATH).toBe("data/repos.sqlite")
    })

    it("distinguishes a database older than the code from one newer than the code", () => {
        // At 2am these need different remedies: run the migration vs redeploy.
        expect(() => openDbAtVersion(1)).toThrow(/migrate/i)
        expect(() => openDbAtVersion(99)).toThrow(/newer|redeploy/i)
    })

    it("skips the version check on request without ever creating the file", () => {
        // migrate:history has to open a database that is still at v1, but a wrong
        // working directory must fail loudly rather than silently produce an empty store.
        const f = join(tmp(), "x.sqlite")
        const created = openDb(f, { create: true })
        created.exec("PRAGMA user_version = 1")
        created.close()
        expect(() => openDb(f, { skipVersionCheck: true })).not.toThrow()
        expect(() => openDb(join(tmpdir(), "definitely-absent.sqlite"), { skipVersionCheck: true })).toThrow(/not found/i)
    })

    it("enforces the history foreign key through openDb", () => {
        // NOT an assertion that PRAGMA foreign_keys === 1: node:sqlite enables FK
        // constraints by default, so that assertion passes with or without the pragma.
        // Assert a real violation instead. The explicit pragma stays in openDb so the
        // behaviour survives a future change to that default.
        const db = migratedDb()
        expect(() =>
            db
                .prepare(
                    `INSERT INTO ${HISTORY_TABLE} (repo_id, first_seen_at, last_seen_at, stars, forks) VALUES (999999, ?, ?, 1, 1)`,
                )
                .run(NOW, NOW),
        ).toThrow(/FOREIGN KEY/i)
    })
})

describe("ISO_OFFSET_SQL", () => {
    it("compares correctly against toISOString values on both sides of the boundary", () => {
        // SQLite's datetime() would render the cutoff as "2026-07-27 12:00:00", and 'T'
        // (0x54) sorts after ' ' (0x20), so the row 12h OLDER than the cutoff would not
        // be selected and the boundary would silently slip by up to a day.
        const db = openDb(":memory:", { create: true })
        db.exec("CREATE TABLE t (ts TEXT)")
        const ins = db.prepare("INSERT INTO t VALUES (?)")
        ins.run("2026-07-27T00:00:00.000Z") // 12h older than the cutoff
        ins.run("2026-07-28T00:00:00.000Z") // newer than the cutoff
        const rows = db
            .prepare(`SELECT ts FROM t WHERE ts < ${ISO_OFFSET_SQL} ORDER BY ts`)
            .all(NOW, "-7 days") as unknown as { ts: string }[]
        expect(rows.map((r) => r.ts)).toEqual(["2026-07-27T00:00:00.000Z"])
    })
})

describe("tx", () => {
    it("rolls back the whole transaction when the callback throws", () => {
        const db = openDb(":memory:", { create: true })
        db.exec("CREATE TABLE t (a INTEGER)")
        expect(() =>
            tx(db, () => {
                db.prepare("INSERT INTO t VALUES (1)").run()
                throw new Error("boom")
            }),
        ).toThrow("boom")
        expect(db.prepare("SELECT count(*) c FROM t").get()).toMatchObject({ c: 0 })
    })

    it("commits and returns the callback's value", () => {
        const db = openDb(":memory:", { create: true })
        db.exec("CREATE TABLE t (a INTEGER)")
        expect(tx(db, () => db.prepare("INSERT INTO t VALUES (1)").run().changes)).toBe(1)
        expect(db.prepare("SELECT count(*) c FROM t").get()).toMatchObject({ c: 1 })
    })
})

describe("assertNodeVersion", () => {
    it("rejects Node below 22.5 and accepts the box's 22.22.1", () => {
        expect(() => assertNodeVersion("v22.4.0")).toThrow(/22\.5/)
        // DO NOT "simplify" this to parseFloat: parseFloat("22.22") === 22.22 < 22.5,
        // which would reject the production box's own Node. Compare major/minor as integers.
        expect(() => assertNodeVersion("v22.22.1")).not.toThrow()
        expect(() => assertNodeVersion("v24.10.0")).not.toThrow()
    })

    it("accepts exactly 22.5.0 and rejects older majors", () => {
        expect(() => assertNodeVersion("v22.5.0")).not.toThrow()
        expect(() => assertNodeVersion("v20.19.0")).toThrow(/22\.5/)
    })

    it("defaults to the running process version", () => {
        expect(() => assertNodeVersion()).not.toThrow()
    })
})

describe("migrationFor", () => {
    it("names the hop that applies to the version actually found", () => {
        // The message is an instruction at 2am. It used to name `migrate:history`
        // whatever the version was — and on a restored v1 snapshot under v3 code that
        // migration stamped the store "v3" without the v3 column.
        expect(migrationFor(1)).toContain("migrate:history")
        expect(migrationFor(undefined)).toContain("migrate:sqlite")
        // A version with no known upgrade path must say so rather than naming a migration
        // that would not apply — the old message named migrate:history unconditionally.
        expect(migrationFor(2)).toMatch(/no migration/)
    })

    it("refuses to invent a migration for a version it does not know", () => {
        expect(migrationFor(99)).toMatch(/no migration/)
    })
})
