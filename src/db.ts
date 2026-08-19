// src/db.ts
//
// The only module in the project that touches `node:sqlite`. Everything else goes
// through `openDb` / `tx` so the pragmas and the schema-version assertion cannot be
// forgotten by a new caller.
import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

/** Schema version stamped by the migration into `PRAGMA user_version`. */
export const SCHEMA_VERSION = 3

/**
 * SQLite's datetime() emits "2026-07-27 12:00:00" — space separator, no milliseconds,
 * no Z — which does NOT string-compare correctly against toISOString() values. Measured:
 * a row 12h older than a datetime()-computed cutoff is excluded, because 'T' (0x54)
 * sorts after ' ' (0x20). strftime with this format round-trips exactly.
 *
 * Both `?`s are bound: the base timestamp, then the offset (e.g. `'-7 days'`). Every
 * window comparison against a stored timestamp goes through this constant.
 */
export const ISO_OFFSET_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', ?, ?)"

/** Location of the store, relative to the repo root. Never hardcode it elsewhere. */
export const DB_PATH = "data/repos.sqlite"

/** `node:sqlite` landed in Node 22.5. */
const MIN_NODE_MAJOR = 22
const MIN_NODE_MINOR = 5

/** Milliseconds a connection waits for a held lock before returning SQLITE_BUSY. */
const BUSY_TIMEOUT_MS = 5000

const MEMORY_PATH = ":memory:"

/**
 * Throws unless the running (or supplied) Node is at least 22.5, the version that
 * introduced `node:sqlite`.
 */
export function assertNodeVersion(version: string = process.version): void {
    const parts = /^v?(\d+)\.(\d+)/.exec(version)
    if (!parts) {
        throw new Error(`unrecognised Node version "${version}" — node:sqlite requires Node >= 22.5`)
    }
    // Major and minor are compared as INTEGERS on purpose. parseFloat("22.22") is
    // 22.22, which is less than 22.5, so a float comparison would reject Node 22.22.1
    // — the production box's own version.
    const major = Number.parseInt(parts[1], 10)
    const minor = Number.parseInt(parts[2], 10)
    const ok = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)
    if (!ok) {
        throw new Error(`Node ${version} is too old — node:sqlite requires Node >= 22.5`)
    }
}

/**
 * Opens the store with WAL, `synchronous=FULL`, foreign keys and a per-connection
 * `busy_timeout`.
 *
 * With `create` unset the file must already exist and carry `user_version =
 * SCHEMA_VERSION`; only the migrations are allowed to create schema.
 *
 * `skipVersionCheck` is for `migrate:history` alone: it must open a database that is
 * still at v1. It deliberately does NOT imply `create`, because `create` also skips the
 * existsSync guard, and a wrong working directory would then silently produce an empty
 * database instead of failing.
 */
/**
 * The migration that upgrades FROM the version actually found.
 *
 * Naming a fixed command here was a live hazard: the message said `migrate:history`
 * regardless of version, and on a restored v1 snapshot under v3 code that migration used
 * to stamp the store "v3" without the v3 column. At 2am an error message is an
 * instruction, so it has to name the hop that actually applies.
 */
export function migrationFor(version: number | undefined): string {
    if (version === undefined || version === 0) {
        return "npm run migrate:sqlite (the store has not been created yet)"
    }
    const ladder: Record<number, string> = {
        1: "npm run migrate:history, then npm run migrate:attempts",
        2: "npm run migrate:attempts",
    }
    return (
        ladder[version] ??
        `no migration from user_version ${version} — this store is not one this code recognises`
    )
}

export function openDb(path: string, opts: { create?: boolean; skipVersionCheck?: boolean } = {}): DatabaseSync {
    assertNodeVersion()
    const create = opts.create === true
    const isMemory = path === MEMORY_PATH

    if (!create && !isMemory && !existsSync(path)) {
        throw new Error(`database not found at ${path} — run npm run migrate:sqlite`)
    }

    const db = new DatabaseSync(path)
    try {
        db.exec(`PRAGMA journal_mode = WAL`)
        db.exec(`PRAGMA synchronous = FULL`)
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
        // node:sqlite happens to enable foreign keys by default today. Stated explicitly
        // so `repo_stats_history.repo_id REFERENCES repos(id)` stays enforced if that
        // default ever changes — it is per-connection, not stored in the file.
        db.exec(`PRAGMA foreign_keys = ON`)

        // `:memory:` silently ignores journal_mode=WAL and reports "memory", so the
        // assertion only makes sense for a file database.
        if (!isMemory) {
            const mode = pragma<{ journal_mode?: string }>(db, "journal_mode")?.journal_mode
            if (mode !== "wal") {
                throw new Error(`failed to enable WAL on ${path} — journal_mode is ${String(mode)}`)
            }
        }

        if (!create && opts.skipVersionCheck !== true) {
            const version = pragma<{ user_version?: number }>(db, "user_version")?.user_version
            // Two distinct remedies, so they get two distinct messages: at 2am "run the
            // migration" and "redeploy" are not interchangeable. Lowering SCHEMA_VERSION
            // is never the fix for the second one.
            if (version !== undefined && version > SCHEMA_VERSION) {
                throw new Error(
                    `database at ${path} has user_version ${version}, but this code expects ${SCHEMA_VERSION}` +
                        ` — the database is newer than this code; redeploy the newer code`,
                )
            }
            if (version !== SCHEMA_VERSION) {
                throw new Error(
                    `database at ${path} has user_version ${String(version)}, expected ${SCHEMA_VERSION}` +
                        ` — run ${migrationFor(version)}`,
                )
            }
        }
    } catch (err) {
        db.close()
        throw err
    }

    return db
}

/**
 * Runs `fn` inside a `BEGIN IMMEDIATE` transaction, committing on return and rolling
 * back on throw. Always IMMEDIATE: `busy_timeout` does not apply to upgrading a
 * deferred read transaction to a write one.
 */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE")
    try {
        const result = fn()
        db.exec("COMMIT")
        return result
    } catch (err) {
        try {
            db.exec("ROLLBACK")
        } catch {
            // SQLite may have already unwound the transaction; the original error wins.
        }
        throw err
    }
}

function pragma<T>(db: DatabaseSync, name: string): T | undefined {
    return db.prepare(`PRAGMA ${name}`).get() as T | undefined
}
