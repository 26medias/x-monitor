// src/export-sqlite.ts
//
// Publishes the SQLite store itself as an artifact, alongside the markdown catalog.
//
//   npm run export:sqlite                                       overwrite data/repos.sqlite
//   npm run export:sqlite -- --out ../awesome-ai-repos/data/repos.sqlite
//
// `deploy.sh` writes this into the catalog repo before `git add -A`, so every published
// push carries the database next to the generated markdown.
//
// **The snapshot is taken with `VACUUM INTO`, never a file copy.** The store is a WAL
// database — three files — so copying `repos.sqlite` alone publishes a stale or corrupt
// database, and copying all three under a live `discover` publishes a torn set. Nothing
// downstream would notice: the result opens fine and simply holds the wrong data.
import { randomUUID } from "node:crypto"
import { mkdir, readdir, rm, rename, stat } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { DB_PATH, openDb } from "./db.ts"
import { isProcessAlive } from "./proc.ts"

const DEFAULT_OUT = "data/repos.sqlite"

/** A publish may lose 2% of the corpus to deletions; more than that is a bug, not a day. */
const DEFAULT_MIN_RATIO = 0.98

export interface ExportSqliteOptions {
    /** Minimum new/previous repo-count ratio. Default 0.98. */
    minRatio?: number
}

/**
 * Writes a vacuumed, fully checkpointed copy of the store to `outPath`, returning the
 * number of repo rows it contains.
 *
 * Throws — leaving any existing snapshot untouched — when the store fails
 * `PRAGMA integrity_check`, when it holds no repos at all, or when the corpus has
 * collapsed below `minRatio` of the snapshot being replaced. The guards matter more here
 * than for the CSV: this file is committed and pushed unconditionally, so a bad export
 * would be distributed to everyone who pulls the catalog.
 */
export async function exportSqlite(
    db: DatabaseSync,
    outPath: string,
    opts: ExportSqliteOptions = {},
): Promise<number> {
    const minRatio = opts.minRatio ?? DEFAULT_MIN_RATIO

    // Swept BEFORE the guards, not after: the run most likely to strand a scratch is also
    // the run most likely to be refused, and a refusal that leaves one behind means
    // `deploy.sh` commits and pushes it. Cleanup must not be contingent on success.
    const dir = dirname(outPath)
    await mkdir(dir, { recursive: true })
    await sweepScratch(dir, basename(outPath))

    const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined)
        ?.integrity_check
    if (integrity !== "ok") {
        throw new Error(`refusing to export: PRAGMA integrity_check reported ${String(integrity)}`)
    }

    const counts = countsOf(db)
    if (counts.rows === 0) {
        throw new Error(`refusing to write ${outPath}: the export is empty (0 repos)`)
    }

    // Both populations are guarded, because the two published artifacts describe different
    // ones and must not disagree about a catastrophe. This file ships every row, so its
    // total can only grow; the CSV ships only `gone_at IS NULL`, so a mass false-gone leaves
    // the total untouched while gutting the catalog. Guarding the total alone made this
    // export accept exactly what `export-csv` refuses, and the publish survived that
    // contradiction only because `deploy.sh` happens to run the CSV first under `set -e`.
    const previous = await countPrevious(outPath)
    for (const [label, now, before] of [
        ["repos", counts.rows, previous.rows],
        ["publishable repos", counts.publishable, previous.publishable],
    ] as const) {
        if (before > 0 && now < before * minRatio) {
            throw new Error(
                `refusing to write ${outPath}: the export would shrink from ${before} to ${now} ${label},` +
                    ` below the ${minRatio} ratio guard`,
            )
        }
    }
    const rows = counts.rows

    // Vacuum to a scratch name and rename into place. `VACUUM INTO` refuses to write to a
    // path that already exists, so writing straight to `outPath` would succeed on the
    // first publish and fail on every one after it. The rename also makes the swap
    // atomic: a reader never sees a half-written database at the published path.
    // The pid alone is not unique: two exports in one process pick the same name and
    // collide deterministically, since `VACUUM INTO` refuses an existing path.
    const scratch = `${outPath}.${process.pid}.${randomUUID()}.tmp`
    try {
        db.prepare("VACUUM INTO ?").run(scratch)
        await rename(scratch, outPath)
    } catch (err) {
        await rm(scratch, { force: true })
        throw err
    }

    return rows
}

/**
 * Repo count in the snapshot about to be replaced, or 0 when there is nothing usable
 * there yet.
 *
 * Opened read-only and deliberately NOT through `openDb`, for two reasons. `openDb`
 * asserts `user_version`, so the first publish after a schema bump would throw on the
 * previous snapshot, fall into the `catch` below, and silently disarm the shrink guard on
 * exactly the run most likely to need it. It also sets `journal_mode = WAL`, which is a
 * write to the artifact we are only reading.
 *
 * An unreadable or foreign file still counts as no baseline rather than an error — a
 * half-written snapshot must not wedge every future publish.
 */
/** Total rows, and the subset the CSV/catalog would actually publish. */
interface Counts {
    rows: number
    publishable: number
}

function countsOf(db: DatabaseSync): Counts {
    const row = db
        .prepare("SELECT count(*) rows, count(*) FILTER (WHERE gone_at IS NULL) publishable FROM repos")
        .get() as unknown as Counts
    return { rows: Number(row.rows), publishable: Number(row.publishable) }
}

async function countPrevious(path: string): Promise<Counts> {
    const none: Counts = { rows: 0, publishable: 0 }
    try {
        // `stat`, not `readFile`: this is an existence check, and the artifact is several
        // megabytes that would otherwise be read into memory and thrown away.
        await stat(path)
    } catch {
        return none
    }
    let db: DatabaseSync
    try {
        db = new DatabaseSync(path, { readOnly: true })
    } catch {
        return none
    }
    try {
        return countsOf(db)
    } catch {
        return none
    } finally {
        db.close()
    }
}

/** How long a scratch of unknown provenance is left alone before being swept. */
const SCRATCH_MIN_AGE_MS = 5 * 60_000

/**
 * Beyond this, a scratch is swept even though its pid looks alive.
 *
 * Pids are recycled: without this, one unlucky recycle pins a stale multi-MB file in the
 * catalog repo forever. No export runs for an hour — `VACUUM INTO` on this store is
 * seconds — so an "owner" this old is not the owner.
 */
const SCRATCH_MAX_AGE_MS = 60 * 60_000

/**
 * Removes every `<artifact>.*.tmp` left behind by an interrupted export.
 *
 * Nothing here may throw. This module's whole stated policy is that a stray file must not
 * wedge future publishes, and `deploy.sh` runs under `set -euo pipefail`, so a rejected
 * `rm` would abort the deploy on every run until someone SSHes into the box. Hence
 * `recursive` (a `.tmp` that is somehow a directory yields EISDIR, which `force` does not
 * suppress) and a per-entry catch.
 */
async function sweepScratch(dir: string, base: string): Promise<void> {
    let entries: string[]
    try {
        entries = await readdir(dir)
    } catch {
        return
    }
    // Anchored on both ends so only this module's scratch names ever match — never the
    // artifact itself, and never an unrelated file someone put in the catalog.
    for (const entry of entries) {
        if (!entry.startsWith(`${base}.`) || !entry.endsWith(".tmp")) continue
        const path = join(dir, entry)
        try {
            const info = await stat(path)
            const age = Date.now() - info.mtimeMs
            const pid = pidOf(entry, base)

            // Ownership, not age, decides. An age window gets the common case backwards:
            // an operator re-running a crashed deploy meets a seconds-old ORPHAN, which a
            // young-means-live rule preserves — straight into `git add -A` and the push.
            if (pid !== null && isProcessAlive(pid) && age < SCRATCH_MAX_AGE_MS) continue
            // Unparseable name: not ours to reason about, so fall back to being patient.
            if (pid === null && age < SCRATCH_MIN_AGE_MS) continue

            await rm(path, { force: true, recursive: true })
        } catch {
            // Someone else's file, a race, a permission problem: leave it and publish.
        }
    }
}

/** The pid embedded in `<artifact>.<pid>.<uuid>.tmp`, or null if the name is not ours. */
function pidOf(entry: string, base: string): number | null {
    const rest = entry.slice(base.length + 1, -".tmp".length)
    const pid = Number.parseInt(rest.split(".")[0] ?? "", 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
}

/* ── CLI ─────────────────────────────────────────────────────────── */

interface Options {
    out: string
}

function parseArgs(argv: string[]): Options {
    const o: Options = { out: DEFAULT_OUT }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        const next = argv[i + 1]
        if (a === "--out") {
            // A bare trailing `--out` would otherwise reach `resolve()` as undefined and
            // abort the whole `set -e` deploy with an ERR_INVALID_ARG_TYPE stack trace.
            if (next === undefined) throw new Error("--out requires a path")
            o.out = next
            i++
        } else {
            throw new Error(`unknown argument ${JSON.stringify(a)}`)
        }
    }
    return o
}

async function main(): Promise<number> {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const outPath = resolve(rootDir, opts.out)

    // openDb asserts `user_version`, so an unmigrated or foreign store fails here rather
    // than publishing a plausible-looking database with the wrong schema.
    const db = openDb(resolve(rootDir, DB_PATH))
    try {
        const rows = await exportSqlite(db, outPath)
        console.log(JSON.stringify({ rows, out: outPath }))
        return 0
    } finally {
        db.close()
    }
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().then(
        (code) => process.exit(code),
        (e) => {
            console.error(e)
            process.exit(1)
        },
    )
}
