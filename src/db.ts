// src/db.ts
//
// The only module in the project that touches `node:sqlite`. Everything else goes
// through `openDb` / `tx` so the pragmas and the schema-version assertion cannot be
// forgotten by a new caller.
import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"

/** Schema version stamped by the migration into `PRAGMA user_version`. */
export const SCHEMA_VERSION = 1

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
 * Opens the store with WAL, `synchronous=FULL` and a per-connection `busy_timeout`.
 *
 * With `create` unset the file must already exist and carry `user_version =
 * SCHEMA_VERSION`; only the migration is allowed to create schema.
 */
export function openDb(path: string, opts: { create?: boolean } = {}): DatabaseSync {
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

        // `:memory:` silently ignores journal_mode=WAL and reports "memory", so the
        // assertion only makes sense for a file database.
        if (!isMemory) {
            const mode = pragma<{ journal_mode?: string }>(db, "journal_mode")?.journal_mode
            if (mode !== "wal") {
                throw new Error(`failed to enable WAL on ${path} — journal_mode is ${String(mode)}`)
            }
        }

        if (!create) {
            const version = pragma<{ user_version?: number }>(db, "user_version")?.user_version
            if (version !== SCHEMA_VERSION) {
                throw new Error(
                    `database at ${path} has user_version ${String(version)}, expected ${SCHEMA_VERSION}` +
                        ` — run npm run migrate:sqlite`,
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
