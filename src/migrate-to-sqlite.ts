// src/migrate-to-sqlite.ts
//
// One-shot, verified import of data/github-repos.csv into the SQLite store.
//
// ⚠ The published CSV is no longer a faithful dump of the store: `export-csv.ts` filters
// `gone_at IS NULL`. Re-importing it therefore drops every repo confirmed dead, and since
// `discover` dedupes against the database, those URLs immediately look brand new — fresh
// classification spend, and they return to the catalog with `gone_at` cleared. To restore
// the store, use a `data/backups/repos-*.sqlite` snapshot, not the CSV.
//
//   npm run migrate:sqlite              dry run into an in-memory database
//   npm run migrate:sqlite -- --apply   create data/repos.sqlite and import for real
//
// The import refuses a non-empty table, so a double-run or a database that `discover`
// created first fails loudly instead of duplicating 7,455 rows. Verification compares
// FIELD VALUES, not bytes: `csvEscape` quotes only when needed, so a source field that
// was quoted unnecessarily round-trips to different bytes with the same value, and the
// 8 legacy short rows gain trailing commas by design. Byte equality would go red for
// benign reasons, and an operator who learns to wave through a red check is the risk
// this is guarding against.
import { mkdir, readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { CSV_COLUMNS, parseCsvLine, type RepoRecord } from "./csv.ts"
import { DB_PATH, SCHEMA_VERSION, openDb, tx } from "./db.ts"
import { REPOS_SCHEMA, rowToRecord, starsToDb, type RepoRow } from "./schema-sql.ts"

// Re-exported so callers that think of these as "the row shape" need only one import.
export { rowToRecord, starsToDb, type RepoRow }

const DEFAULT_CSV = "data/github-repos.csv"

/** Mismatches beyond this are not printed; `verified` still reflects all of them. */
const MAX_REPORTED_MISMATCHES = 20

/**
 * Parses the CSV body into export-contract records, padding the legacy short rows.
 *
 * Row numbers in errors are 1-based over data rows, matching what an operator sees
 * after subtracting the header.
 */
function parseCsvRecords(csv: string): RepoRecord[] {
    const lines = csv.trim().split("\n")
    const out: RepoRecord[] = []
    for (let i = 1; i < lines.length; i++) {
        if (!lines[i].trim()) continue
        const fields = parseCsvLine(lines[i])
        if (fields.length > CSV_COLUMNS.length) {
            throw new Error(`row ${i}: expected at most ${CSV_COLUMNS.length} fields, got ${fields.length}`)
        }
        const rec = {} as Record<string, string>
        // The 8 legacy rows stop after `language`; the missing columns become "".
        CSV_COLUMNS.forEach((col, idx) => (rec[col] = fields[idx] ?? ""))
        out.push(rec as unknown as RepoRecord)
    }
    return out
}

const INSERT_SQL = `
INSERT INTO repos (
    repo_author, repo_name, repo_url, stars, postid, description,
    domain, subdomain, repo_type, language, platforms, targets, is_resource_list, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`

/**
 * Imports every row, in file order, in one transaction. Returns the number of rows
 * inserted. Throws — leaving the table untouched — if it is not already empty, if any
 * `stars` value is unusable, or if two rows share a URL up to case.
 */
export function importCsv(db: DatabaseSync, csv: string, nowIso: string): number {
    const existing = Number((db.prepare("SELECT count(*) c FROM repos").get() as { c: number }).c)
    if (existing > 0) {
        throw new Error(`repos table is not empty (${existing} rows) — refusing to import`)
    }

    const records = parseCsvRecords(csv)
    // Converted before the transaction opens, so a bad value never takes a write lock.
    const stars = records.map((r, i) => starsToDb(r.stars, `row ${i + 1}`))

    const stmt = db.prepare(INSERT_SQL)
    return tx(db, () => {
        let inserted = 0
        records.forEach((r, i) => {
            // DatabaseSync has no `.changes` property (it is undefined); sum per run().
            const res = stmt.run(
                r.repo_author, r.repo_name, r.repo_url, stars[i], r.postid, r.description,
                r.domain, r.subdomain, r.repo_type, r.language, r.platforms, r.targets,
                r.is_resource_list, nowIso,
            )
            inserted += Number(res.changes)
        })
        return inserted
    })
}

export interface VerifyResult {
    ok: boolean
    mismatches: string[]
    rows: number
}

/**
 * Compares the stored rows against the CSV by field value across all 13 exported
 * columns, plus the row count and the distinct-URL count. Never throws on a
 * difference — it reports one, so the operator sees every problem at once.
 */
export function verifyImport(db: DatabaseSync, csv: string): VerifyResult {
    const expected = parseCsvRecords(csv)
    const stored = db.prepare("SELECT * FROM repos ORDER BY id").all() as unknown as RepoRow[]
    const actual = stored.map(rowToRecord)
    const mismatches: string[] = []

    if (actual.length !== expected.length) {
        mismatches.push(`row count: csv has ${expected.length}, database has ${actual.length}`)
    }

    const shared = Math.min(actual.length, expected.length)
    for (let i = 0; i < shared; i++) {
        for (const col of CSV_COLUMNS) {
            if (actual[i][col] !== expected[i][col]) {
                mismatches.push(
                    `row ${i + 1}: ${col} — csv ${JSON.stringify(expected[i][col])},` +
                        ` database ${JSON.stringify(actual[i][col])}`,
                )
            }
        }
    }

    const distinct = Number((db.prepare("SELECT count(DISTINCT lower(repo_url)) c FROM repos").get() as { c: number }).c)
    if (distinct !== actual.length) {
        mismatches.push(`distinct repo_url count: ${distinct}, expected ${actual.length}`)
    }

    return { ok: mismatches.length === 0, mismatches, rows: actual.length }
}

/** `PRAGMA integrity_check` returns `{ integrity_check: "ok" }` when healthy. */
function integrityCheck(db: DatabaseSync): string {
    const row = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined
    return row?.integrity_check ?? "unknown"
}

/** Creates the schema when absent; asserts the version when it is already there. */
function ensureSchema(db: DatabaseSync): void {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'repos'").get()
    if (!table) db.exec(REPOS_SCHEMA)

    const version = (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version
    if (version !== SCHEMA_VERSION) {
        throw new Error(`database has user_version ${String(version)}, expected ${SCHEMA_VERSION}`)
    }
}

/* ── CLI ─────────────────────────────────────────────────────────── */

interface Options {
    apply: boolean
    csv: string
    db: string
}

function parseArgs(argv: string[]): Options {
    const o: Options = { apply: false, csv: DEFAULT_CSV, db: DB_PATH }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === "--apply") o.apply = true
        else if (a === "--csv") o.csv = argv[++i]
        else if (a === "--db") o.db = argv[++i]
    }
    return o
}

async function main(): Promise<number> {
    const opts = parseArgs(process.argv.slice(2))
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const csvPath = resolve(rootDir, opts.csv)
    const dbPath = resolve(rootDir, opts.db)
    const nowIso = new Date().toISOString()

    const csv = await readFile(csvPath, "utf8")

    let db: DatabaseSync
    if (opts.apply) {
        await mkdir(dirname(dbPath), { recursive: true })
        db = openDb(dbPath, { create: true })
    } else {
        // A dry run does the whole import and verification, then throws it away.
        db = openDb(":memory:", { create: true })
    }

    try {
        ensureSchema(db)
        const rows = importCsv(db, csv, nowIso)
        const v = verifyImport(db, csv)
        const integrity = integrityCheck(db)

        if (!v.ok) {
            console.error(`verification failed: ${v.mismatches.length} mismatches`)
            for (const m of v.mismatches.slice(0, MAX_REPORTED_MISMATCHES)) console.error(`  ${m}`)
            if (v.mismatches.length > MAX_REPORTED_MISMATCHES) {
                console.error(`  ... and ${v.mismatches.length - MAX_REPORTED_MISMATCHES} more`)
            }
        }

        console.log(
            JSON.stringify({
                rows,
                verified: v.ok,
                mismatches: v.mismatches.slice(0, MAX_REPORTED_MISMATCHES),
                integrity,
                dryRun: !opts.apply,
                csv: csvPath,
                db: opts.apply ? dbPath : ":memory:",
                targetExists: existsSync(dbPath),
            }),
        )
        return v.ok && integrity === "ok" && rows > 0 ? 0 : 1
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
