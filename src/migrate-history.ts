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
import { DB_PATH, SCHEMA_VERSION, openDb, tx } from "./db.ts"
import { HISTORY_SCHEMA, HISTORY_TABLE } from "./schema-sql.ts"

/** The only version this migration knows how to upgrade from. */
const FROM_VERSION = 1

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
    if (version === SCHEMA_VERSION) return "already-current"
    if (version !== FROM_VERSION) {
        throw new Error(
            `database is at user_version ${String(version)}, expected ${FROM_VERSION}` +
                ` — refusing to migrate to ${SCHEMA_VERSION}`,
        )
    }

    tx(db, () => {
        db.exec(HISTORY_SCHEMA)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    })
    return "migrated"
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
