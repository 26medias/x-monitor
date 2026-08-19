// src/migrate-attempts.ts
//
// Schema v2 -> v3: adds `repos.last_attempt_at` and bumps `PRAGMA user_version` to 3.
//
//   npm run migrate:attempts                    migrate data/repos.sqlite in place
//   npm run migrate:attempts -- --down          reverse it
//   npm run migrate:attempts -- --db /tmp/copy.sqlite
//
// Additive and idempotent. `ALTER TABLE ADD COLUMN` with a constant default is a
// metadata-only change in SQLite — measured at ~3ms on 9,466 rows, no table rewrite — so
// the write lock is held for a negligible window.
//
// `--down` is the PRIMARY rollback for this hop, not a snapshot restore: it is ~15ms,
// loses nothing, and leaves a store the previous code opens cleanly. Restoring a daily
// snapshot would additionally throw away every repo discovered and every history row
// written since it was taken, on an appliance that is the only copy.
//
// ⚠ `openDb` asserts the schema version EXACTLY, and `discover` re-opens the store every
// ~15 minutes, so this must run with `x-monitor-discover.service` stopped. See
// deploy/ATTEMPT-TRACKING-CUTOVER.md.
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { DB_PATH, openDb, tx } from "./db.ts"

/**
 * Both versions are LITERALS, never `SCHEMA_VERSION`.
 *
 * A migration is one fixed hop between two fixed versions; it must not move because a
 * later, unrelated migration was added. `migrate-history.ts` stamped the constant, and the
 * consequence was that the next bump made it mark a v1 store "v3" without the v3 table —
 * which `openDb` then accepted. Pinning also makes `--down` work after the code has been
 * reverted, which is exactly when a rollback is needed.
 */
const FROM_VERSION = 2
const TO_VERSION = 3

const COLUMN = "last_attempt_at"

export type MigrateResult = "migrated" | "already-current" | "repaired"
export type DownResult = "reversed" | "already-down"

function userVersion(db: DatabaseSync): number | undefined {
    return (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version
}

/** The v3 shape, checked structurally rather than inferred from the version stamp. */
export function hasAttemptColumn(db: DatabaseSync): boolean {
    const cols = db.prepare("PRAGMA table_info(repos)").all() as unknown as { name: string }[]
    return cols.some((c) => c.name === COLUMN)
}

function assertPostCondition(db: DatabaseSync): void {
    if (!hasAttemptColumn(db)) {
        throw new Error(
            `database claims user_version ${TO_VERSION} but has no repos.${COLUMN} column` +
                ` — it was stamped by a migration that did not run; restore a snapshot`,
        )
    }
}

/**
 * Applies the v2 -> v3 upgrade.
 *
 * Returns `already-current` for a database already at `TO_VERSION`, `repaired` for the
 * half-applied state (column present, version not bumped — what an aborted manual attempt
 * leaves behind), and throws, writing nothing, for any other version.
 *
 * The post-condition is asserted on the `already-current` path too. Version-keyed
 * idempotency alone would certify a store that a previous buggy migration stamped without
 * ever creating the column, which is precisely how such a store survives a restore intact.
 */
export function migrateAttempts(db: DatabaseSync): MigrateResult {
    const version = userVersion(db)

    if (version === TO_VERSION) {
        assertPostCondition(db)
        return "already-current"
    }
    if (version !== FROM_VERSION) {
        throw new Error(
            `database is at user_version ${String(version)}, expected ${FROM_VERSION}` +
                ` — refusing to migrate to ${TO_VERSION}`,
        )
    }

    // The column can already exist at v2 if a manual attempt was interrupted between the
    // ALTER and the bump. Re-running the ALTER would throw `duplicate column name` and
    // leave the store stuck at v2 forever, so finish the job instead of failing it.
    const needsColumn = !hasAttemptColumn(db)

    tx(db, () => {
        if (needsColumn) db.exec(`ALTER TABLE repos ADD COLUMN ${COLUMN} TEXT`)
        db.exec(`PRAGMA user_version = ${TO_VERSION}`)
        assertPostCondition(db)
    })
    return needsColumn ? "migrated" : "repaired"
}

/**
 * Reverses the hop: drops the column and restores `user_version`.
 *
 * `DROP COLUMN` needs SQLite >= 3.35 and fails if any index, view or trigger references the
 * column — which is why `last_attempt_at` is deliberately unindexed and folded into the
 * ORDER BY instead. It also re-parses the stored `CREATE TABLE` text, so a standalone
 * comment line above the column would be left dangling and fail with "incomplete input";
 * see the note in schema-sql.ts.
 */
export function reverseAttempts(db: DatabaseSync): DownResult {
    const version = userVersion(db)
    if (version === FROM_VERSION && !hasAttemptColumn(db)) return "already-down"
    if (version !== TO_VERSION && version !== FROM_VERSION) {
        throw new Error(`database is at user_version ${String(version)} — refusing to reverse to ${FROM_VERSION}`)
    }

    tx(db, () => {
        if (hasAttemptColumn(db)) db.exec(`ALTER TABLE repos DROP COLUMN ${COLUMN}`)
        db.exec(`PRAGMA user_version = ${FROM_VERSION}`)
        if (hasAttemptColumn(db)) {
            throw new Error(`repos.${COLUMN} survived the drop — refusing to claim the store was reversed`)
        }
    })
    return "reversed"
}

/* ── CLI ─────────────────────────────────────────────────────────── */

function parseArgs(argv: string[]): { db: string; down: boolean } {
    const o = { db: DB_PATH, down: false }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === "--down") o.down = true
        else if (a === "--db") {
            const next = argv[i + 1]
            if (next === undefined) throw new Error("--db requires a path")
            o.db = next
            i++
        } else throw new Error(`unknown argument ${JSON.stringify(a)}`)
    }
    return o
}

function main(): number {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const dbPath = resolve(rootDir, opts.db)

    // `skipVersionCheck` is mandatory in BOTH directions: this binary must open a store
    // whose version does not match the code, since that is the entire point of a migration.
    const db = openDb(dbPath, { skipVersionCheck: true })
    try {
        const result = opts.down ? reverseAttempts(db) : migrateAttempts(db)
        console.log(
            JSON.stringify({
                result,
                userVersion: userVersion(db),
                // Printed so the runbook CHECKS the shape rather than inferring it from the
                // version — that inference is what let a broken store look healthy.
                hasColumn: hasAttemptColumn(db),
                repos: Number((db.prepare("SELECT count(*) c FROM repos").get() as { c: number }).c),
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
