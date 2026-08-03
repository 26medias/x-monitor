// src/backup-db.ts
//
// Daily snapshots of the SQLite store.
//
// The database is a WAL database, which means THREE files (`.sqlite`, `-wal`,
// `-shm`). Copying the main file alone yields a stale or outright corrupt database,
// and copying all three under a live writer yields a torn set. `VACUUM INTO` is the
// only safe snapshot: SQLite writes a fresh, fully checkpointed database from a
// consistent read of the source. Never file-copy the store.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

const PREFIX = "repos-"
const SUFFIX = ".sqlite"

/** Only files this module wrote are ever pruned. */
const SNAPSHOT_RE = /^repos-\d{4}-\d{2}-\d{2}\.sqlite$/

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * Writes `dir/repos-<date>.sqlite` and prunes all but the newest `keep` snapshots,
 * returning the path written — or `null` when today's snapshot already exists.
 *
 * The skip is the point: this is called before every write run, and an unconditional
 * backup would overwrite a known-good snapshot with a corrupted one within minutes of
 * the corruption appearing.
 *
 * `todayIso` may be a date or a full ISO timestamp; only the date part is used.
 */
export function backupDb(db: DatabaseSync, dir: string, todayIso: string, keep: number): string | null {
    if (!Number.isInteger(keep) || keep < 1) {
        // keep = 0 would prune the snapshot this call just wrote.
        throw new Error(`backupDb: keep must be an integer >= 1, got ${keep}`)
    }
    const date = todayIso.slice(0, 10)
    if (!DATE_RE.test(date)) {
        // A malformed name would also fall outside SNAPSHOT_RE and never be pruned.
        throw new Error(`backupDb: expected an ISO date, got ${JSON.stringify(todayIso)}`)
    }

    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${PREFIX}${date}${SUFFIX}`)
    if (existsSync(path)) return null

    // Vacuum to a scratch name and rename into place. `VACUUM INTO` refuses to write an
    // existing file, so a snapshot interrupted half-way would otherwise claim today's
    // name with a truncated database and make every later call that day skip.
    const scratch = `${path}.${process.pid}.tmp`
    try {
        rmSync(scratch, { force: true })
        db.prepare("VACUUM INTO ?").run(scratch)
        renameSync(scratch, path)
    } catch (err) {
        rmSync(scratch, { force: true })
        throw err
    }

    prune(dir, keep)
    return path
}

/** Deletes the oldest snapshots, keeping the newest `keep`. ISO names sort chronologically. */
function prune(dir: string, keep: number): void {
    const snapshots = readdirSync(dir)
        .filter((name) => SNAPSHOT_RE.test(name))
        .sort()
    for (const name of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
        rmSync(join(dir, name), { force: true })
    }
}

/**
 * `backupDb` wrapped for use on a live write path.
 *
 * Called before every insert run: the once-a-day skip inside `backupDb` makes that
 * cheap, and it is what keeps the snapshot the *earliest* state of the day rather
 * than the most recently corrupted one.
 *
 * A failed snapshot must never stop discovery — losing a backup is recoverable,
 * losing a scrape run plus its LLM spend is not — so this logs and returns null
 * instead of throwing.
 */
export function dailyBackup(
    db: DatabaseSync,
    dir: string,
    nowIso: string,
    keep: number,
    logger: { warn(msg: string): void },
): string | null {
    try {
        return backupDb(db, dir, nowIso, keep)
    } catch (e) {
        logger.warn(`daily backup failed (continuing): ${(e as Error).message}`)
        return null
    }
}
