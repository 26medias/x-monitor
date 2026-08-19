// src/tests/migrate-attempts.test.ts
import { describe, it, expect } from "vitest"
import type { DatabaseSync } from "node:sqlite"
import { SCHEMA_VERSION, openDb } from "../db.ts"
import { REPOS_SCHEMA } from "../schema-sql.ts"
import { hasAttemptColumn, migrateAttempts, reverseAttempts } from "../migrate-attempts.ts"

const NOW = "2026-08-19T12:00:00.000Z"

/** A schema-v2 store: the current schema rewound by one hop. */
function v2Db(rows = 3): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    db.exec("ALTER TABLE repos DROP COLUMN last_attempt_at")
    db.exec("PRAGMA user_version = 2")
    const stmt = db.prepare("INSERT INTO repos (repo_author, repo_name, repo_url, created_at) VALUES (?, ?, ?, ?)")
    for (let i = 0; i < rows; i++) stmt.run("a", `r${i}`, `https://github.com/a/r${i}`, NOW)
    return db
}

const version = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version
const count = (db: DatabaseSync) => Number((db.prepare("SELECT count(*) c FROM repos").get() as { c: number }).c)

describe("migrateAttempts", () => {
    it("adds the column, bumps the version, and touches no row", () => {
        const db = v2Db(5)
        expect(migrateAttempts(db)).toBe("migrated")
        expect(version(db)).toBe(3)
        expect(hasAttemptColumn(db)).toBe(true)
        expect(count(db)).toBe(5)
        expect(db.prepare("SELECT count(*) c FROM repos WHERE last_attempt_at IS NULL").get()).toMatchObject({ c: 5 })
    })

    it("is a no-op on a store already at v3", () => {
        const db = v2Db()
        migrateAttempts(db)
        expect(migrateAttempts(db)).toBe("already-current")
    })

    it("stamps exactly 3, not whatever the current schema version happens to be", () => {
        // A migration is one fixed hop. Stamping SCHEMA_VERSION is how migrate-history came
        // to mark a v1 store "v3" without the v3 table.
        expect(SCHEMA_VERSION).toBe(3)
        const db = v2Db()
        migrateAttempts(db)
        expect(version(db)).toBe(3)
    })

    it("refuses any other version and writes nothing", () => {
        const db = v2Db()
        db.exec("PRAGMA user_version = 1")
        expect(() => migrateAttempts(db)).toThrow(/expected 2/)
        expect(hasAttemptColumn(db)).toBe(false)
        expect(version(db)).toBe(1)
    })

    it("refuses a store stamped v3 that never got the column", () => {
        // Exactly what a version-stamping bug produces. Idempotency keyed on the version
        // alone would certify it as healthy and let it survive a restore untouched.
        const db = v2Db()
        db.exec("PRAGMA user_version = 3")
        expect(() => migrateAttempts(db)).toThrow(/stamped by a migration|has no repos/)
    })

    it("repairs a half-applied migration instead of throwing duplicate column", () => {
        // What an interrupted manual attempt leaves behind. Re-running the ALTER would
        // throw and strand the store at v2 forever.
        const db = v2Db()
        db.exec("ALTER TABLE repos ADD COLUMN last_attempt_at TEXT")
        expect(migrateAttempts(db)).toBe("repaired")
        expect(version(db)).toBe(3)
    })

})

describe("reverseAttempts", () => {
    it("restores a store the previous code opens cleanly, losing no rows", () => {
        const db = v2Db(7)
        migrateAttempts(db)
        expect(reverseAttempts(db)).toBe("reversed")
        expect(version(db)).toBe(2)
        expect(hasAttemptColumn(db)).toBe(false)
        expect(count(db)).toBe(7)
        expect(db.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" })
    })

    it("is a no-op on a store already reversed", () => {
        const db = v2Db()
        expect(reverseAttempts(db)).toBe("already-down")
    })

    it("round-trips", () => {
        const db = v2Db(4)
        for (let i = 0; i < 3; i++) {
            expect(migrateAttempts(db)).toBe("migrated")
            expect(reverseAttempts(db)).toBe("reversed")
        }
        expect(count(db)).toBe(4)
        expect(version(db)).toBe(2)
    })

    it("refuses a version it does not recognise", () => {
        const db = v2Db()
        db.exec("PRAGMA user_version = 9")
        expect(() => reverseAttempts(db)).toThrow(/refusing to reverse/)
    })
})
