// src/tests/db.test.ts
import { describe, it, expect } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDb, tx, assertNodeVersion, SCHEMA_VERSION, DB_PATH } from "../db.ts"

function tmp(): string {
    return mkdtempSync(join(tmpdir(), "db-"))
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
