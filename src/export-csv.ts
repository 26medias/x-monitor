// src/export-csv.ts
//
// Exports the SQLite store to data/github-repos.csv, the derived public artifact.
//
//   npm run export:csv                          overwrite data/github-repos.csv
//   npm run export:csv -- --out /tmp/check.csv   dry comparison against the live file
//
// This is the ONLY writer of data/github-repos.csv. deploy.sh runs it as step 0 and then
// uploads the file unconditionally, so a valid-but-empty or drastically shorter export
// would destroy the only off-box copy without anything having "failed" — hence the two
// guards below, which run before a single byte is written.
import { readFile, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { CSV_HEADER, recordToCsvLine } from "./csv.ts"
import { DB_PATH, openDb } from "./db.ts"
import { rowToRecord, type RepoRow } from "./schema-sql.ts"

const DEFAULT_OUT = "data/github-repos.csv"

/** An export may lose 2% of the publishable corpus in a day; more than that is a bug. */
const DEFAULT_MIN_RATIO = 0.98

export interface ExportOptions {
    /** Minimum new/previous data-row ratio. Default 0.98. */
    minRatio?: number
}

/**
 * Writes every stored row to `outPath` in `id` order, using the 13-column public
 * contract, and returns the number of data rows written.
 *
 * Throws — leaving any existing file untouched — when the store fails
 * `PRAGMA integrity_check`, when it holds no rows at all, or when the row count has
 * collapsed below `minRatio` of the file being replaced.
 */
export async function exportCsv(db: DatabaseSync, outPath: string, opts: ExportOptions = {}): Promise<number> {
    const minRatio = opts.minRatio ?? DEFAULT_MIN_RATIO

    const integrity = (db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined)
        ?.integrity_check
    if (integrity !== "ok") {
        throw new Error(`refusing to export: PRAGMA integrity_check reported ${String(integrity)}`)
    }

    // Materialised in one go: this is a single consistent WAL snapshot, whereas a
    // paginated read could straddle a concurrent `discover` insert and skip or repeat rows.
    //
    // `gone_at IS NULL` is the publication filter. This CSV feeds the markdown catalog and
    // the public site, and a confirmed-dead repo is a 404 or a takedown page for every
    // reader. The SQLite artifact deliberately does NOT filter — it is the full store.
    // `discover` dedupes against the database, not this file, so a filtered row here can
    // never cause a dead repo to be rediscovered and re-inserted.
    const rows = db.prepare("SELECT * FROM repos WHERE gone_at IS NULL ORDER BY id").all() as unknown as RepoRow[]

    if (rows.length === 0) {
        throw new Error(`refusing to write ${outPath}: the export is empty (0 rows)`)
    }

    const previous = await countDataLines(outPath)
    if (previous > 0 && rows.length < previous * minRatio) {
        throw new Error(
            `refusing to write ${outPath}: the export would shrink from ${previous} to ${rows.length} rows,` +
                ` below the ${minRatio} ratio guard`,
        )
    }

    const lines = rows.map((row) => recordToCsvLine(rowToRecord(row)))
    await writeFile(outPath, `${CSV_HEADER}\n${lines.join("\n")}\n`, "utf8")
    return rows.length
}

/**
 * Data lines in the file about to be replaced, or 0 when it does not exist yet.
 *
 * A line count is the right measure here: `awesome/data.ts` splits the published CSV on
 * "\n" before parsing, and the schema's newline CHECK is what keeps that true.
 */
async function countDataLines(path: string): Promise<number> {
    let text: string
    try {
        text = await readFile(path, "utf8")
    } catch {
        return 0
    }
    const trimmed = text.trim()
    if (!trimmed) return 0
    return trimmed.split("\n").length - 1 // minus the header
}

/* ── CLI ─────────────────────────────────────────────────────────── */

interface Options {
    out: string
}

function parseArgs(argv: string[]): Options {
    const o: Options = { out: DEFAULT_OUT }
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--out") o.out = argv[++i]
    }
    return o
}

async function main(): Promise<number> {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const outPath = resolve(rootDir, opts.out)

    // openDb asserts `user_version`, so an unmigrated or foreign file fails here rather
    // than producing a plausible-looking short CSV.
    const db = openDb(resolve(rootDir, DB_PATH))
    try {
        const rows = await exportCsv(db, outPath)
        // One JSON line, on stdout, AFTER the file is written — never the file itself:
        // node:sqlite prints an ExperimentalWarning, so a redirect-based export would be
        // one stray write away from a corrupt CSV.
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
            console.error(e instanceof Error ? e.message : e)
            process.exit(1)
        },
    )
}
