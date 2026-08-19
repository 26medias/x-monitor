// src/migrate-history.ts
//
// Schema v1 -> v2: adds `repo_stats_history` and bumps `PRAGMA user_version` to 2.
//
//   npm run migrate:history            migrate data/repos.sqlite in place
//   npm run migrate:history -- --db /tmp/copy.sqlite
//
// Additive and idempotent: it creates one table and one index, touches no existing row,
// and reports `already-current` when run twice. SQLite makes DDL *and* the user_version
// bump transactional, so wrapping both in `tx()` makes the upgrade genuinely
// all-or-nothing — a failure leaves a database that is still a valid v1.
//
// `openDb` asserts the schema version exactly, and `discover` re-opens the store every
// ~15 minutes, so this must be run with `x-monitor-discover.service` stopped. See
// deploy/STATS-REFRESH-CUTOVER.md.
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { DB_PATH, openDb, tx } from "./db.ts"
import { HISTORY_SCHEMA, HISTORY_TABLE } from "./schema-sql.ts"

/** The only version this migration knows how to upgrade from. */
const FROM_VERSION = 1

/**
 * The version this migration produces — a LITERAL, never `SCHEMA_VERSION`.
 *
 * This file used to stamp `SCHEMA_VERSION`, which is correct only while that constant
 * happens to equal 2. The moment the schema moved to 3, running it on a v1 store stamped
 * the store "v3" without ever creating the v3 column: `openDb` then accepted the file,
 * the v3 migration reported `already-current`, and `refresh:stats` died hourly on a
 * missing column. Reachable straight from the documented snapshot-restore path.
 *
 * A migration describes one fixed hop between two fixed versions. It must never move
 * because a later, unrelated migration was added.
 */
const TO_VERSION = 2

function userVersion(db: DatabaseSync): number | undefined {
    return (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version
}

/**
 * Applies the v1 -> v2 upgrade. Returns `"already-current"` for a database that is
 * already at `SCHEMA_VERSION`, and throws — writing nothing — for any other version,
 * because an unrecognised version means the file is not what this code thinks it is.
 */
export function migrateHistory(db: DatabaseSync): "migrated" | "already-current" {
    const version = userVersion(db)
    if (version === TO_VERSION) {
        // Asserted on THIS path too, not only after migrating. A store stamped v2 whose
        // history table is missing is exactly what the old `SCHEMA_VERSION` bug produced,
        // and version-keyed idempotency alone would certify it as healthy.
        assertPostCondition(db)
        return "already-current"
    }
    if (version !== FROM_VERSION) {
        throw new Error(
            `database is at user_version ${String(version)}, expected ${FROM_VERSION}` +
                ` — refusing to migrate to ${TO_VERSION}`,
        )
    }

    tx(db, () => {
        db.exec(HISTORY_SCHEMA)
        db.exec(`PRAGMA user_version = ${TO_VERSION}`)
        // Inside the transaction, so a failed post-condition rolls the DDL back and leaves
        // a database that is still a valid v1 rather than a half-migrated one.
        assertPostCondition(db)
    })
    return "migrated"
}

/** The v2 shape, checked structurally rather than inferred from the version stamp. */
export function hasHistoryTable(db: DatabaseSync): boolean {
    const row = db
        .prepare(`SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='${HISTORY_TABLE}'`)
        .get() as { c: number }
    return Number(row.c) > 0
}

function assertPostCondition(db: DatabaseSync): void {
    if (!hasHistoryTable(db)) {
        throw new Error(
            `database claims user_version ${TO_VERSION} but has no ${HISTORY_TABLE} table` +
                ` — it was stamped by a migration that did not run; restore a snapshot`,
        )
    }
}

/* ── CLI ─────────────────────────────────────────────────────────── */

function parseArgs(argv: string[]): { db: string } {
    const o = { db: DB_PATH }
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--db") o.db = argv[++i]
    }
    return o
}

function count(db: DatabaseSync, table: string): number {
    return Number((db.prepare(`SELECT count(*) c FROM ${table}`).get() as { c: number }).c)
}

function main(): number {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const dbPath = resolve(rootDir, opts.db)

    // NOT `{ create: true }`: that would also skip the existsSync guard, so a wrong
    // working directory would silently create an empty database instead of failing.
    const db = openDb(dbPath, { skipVersionCheck: true })
    try {
        const result = migrateHistory(db)
        console.log(
            JSON.stringify({
                result,
                userVersion: userVersion(db),
                // Printed so the runbook CHECKS the post-condition rather than inferring
                // it from the version, which is the inference that caused the bug.
                hasTable: hasHistoryTable(db),
                repos: count(db, "repos"),
                historyRows: count(db, HISTORY_TABLE),
                db: dbPath,
            }),
        )
        return 0
    } finally {
        db.close()
    }
}

if (import.meta.url === `file://${process.argv[1]}`) {
    try {
        process.exit(main())
    } catch (e) {
        console.error(e)
        process.exit(1)
    }
}
