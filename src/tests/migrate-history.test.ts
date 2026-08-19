// src/tests/migrate-history.test.ts
import { describe, it, expect } from "vitest"
import type { DatabaseSync } from "node:sqlite"
import { SCHEMA_VERSION, openDb } from "../db.ts"
import { HISTORY_TABLE, REPOS_SCHEMA } from "../schema-sql.ts"
import { migrateHistory } from "../migrate-history.ts"

const NOW = "2026-08-03T12:00:00.000Z"

/**
 * A schema-v1 database: the `repos` table exactly as it shipped, `user_version = 1`
 * and no history table. Built by rewinding the current schema rather than keeping a
 * second copy of the v1 DDL, so the two can never drift apart.
 */
function v1Db(): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    db.exec(`DROP TABLE ${HISTORY_TABLE}`)
    // A real v1 store predates every later column, so the rewind must remove them too or
    // the fixture quietly tests a shape that never existed.
    db.exec("ALTER TABLE repos DROP COLUMN last_attempt_at")
    db.exec("PRAGMA user_version = 1")
    return db
}

function seedRepos(db: DatabaseSync, n: number): void {
    const stmt = db.prepare("INSERT INTO repos (repo_author, repo_name, repo_url, created_at) VALUES (?, ?, ?, ?)")
    for (let i = 0; i < n; i++) stmt.run("a", `r${i}`, `https://github.com/a/r${i}`, NOW)
}

describe("migrateHistory", () => {
    it("creates the history table and bumps user_version to 2", () => {
        const db = v1Db()
        expect(migrateHistory(db)).toBe("migrated")
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 2 })
        expect(
            db
                .prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='${HISTORY_TABLE}'`)
                .get(),
        ).toMatchObject({ c: 1 })
    })

    it("stamps exactly 2, never whatever the current schema version happens to be", () => {
        // Now a live instrument: SCHEMA_VERSION is 3, so stamping the constant instead of
        // the literal would mark this v1 store "v3" without the v3 column — which openDb
        // then accepts, while refresh:stats dies hourly on the missing column.
        expect(SCHEMA_VERSION).toBeGreaterThan(2)
        const db = v1Db()
        migrateHistory(db)
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 2 })
    })

    it("reports already-current for a v2 store even when the code is newer", () => {
        // The half-fix — pinning only the PRAGMA and leaving the early return comparing
        // SCHEMA_VERSION — turns the production store and all 14 snapshots into an exit 1
        // at 2am, on a store that is perfectly healthy.
        const db = openDb(":memory:", { create: true })
        db.exec(REPOS_SCHEMA)
        db.exec("PRAGMA user_version = 2")
        expect(migrateHistory(db)).toBe("already-current")
    })

    it("refuses a store stamped v2 whose history table is missing", () => {
        // Exactly what the old bug produced. Version-keyed idempotency alone certifies it
        // as healthy, which is how a broken store survives a restore untouched.
        const db = openDb(":memory:", { create: true })
        db.exec(REPOS_SCHEMA)
        db.exec(`DROP TABLE ${HISTORY_TABLE}`)
        db.exec("PRAGMA user_version = 2")
        expect(() => migrateHistory(db)).toThrow(/no .* table|stamped by a migration/)
    })

    it("is a no-op when already at v2", () => {
        const db = v1Db()
        migrateHistory(db)
        expect(migrateHistory(db)).toBe("already-current")
    })

    it("refuses a database at an unexpected version", () => {
        const db = v1Db()
        db.exec("PRAGMA user_version = 7")
        expect(() => migrateHistory(db)).toThrow(/version 7/)
    })

    it("leaves the database untouched when the migration fails partway", () => {
        const db = v1Db()
        db.exec(`CREATE TABLE ${HISTORY_TABLE} (bogus INTEGER)`) // forces the CREATE to fail
        expect(() => migrateHistory(db)).toThrow()
        // DDL and the user_version bump are both transactional, so it is all-or-nothing.
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 1 })
    })

    it("does not touch existing repo rows", () => {
        const db = v1Db()
        seedRepos(db, 3)
        migrateHistory(db)
        expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 3 })
    })
})
