// src/repos-repo.ts
//
// The read and write path `discover` uses against the SQLite store. Everything here
// works on the 13-field export contract (`RepoRecord`) so the caller never has to know
// about the phase-2 columns, `created_at`, or how `stars` is stored.
import type { DatabaseSync } from "node:sqlite"
import type { RepoRecord } from "./csv.ts"
import { tx } from "./db.ts"
import { starsToDb } from "./schema-sql.ts"

/**
 * `DO NOTHING` on the expression index, not a pre-read: two `discover` processes (or a
 * retry of the same one) can race between the `loadExistingUrls` check and the insert,
 * and the unique index is the only thing that settles that race.
 */
const INSERT_SQL = `
INSERT INTO repos (
    repo_author, repo_name, repo_url, stars, postid, description,
    domain, subdomain, repo_type, language, platforms, targets, is_resource_list, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (lower(repo_url)) DO NOTHING
`

/** One row's bound parameters, in `INSERT_SQL` order. */
type InsertValues = [
    string, string, string, number | null, string, string, string,
    string, string, string, string, string, string, string,
]

/**
 * Every tracked repo URL, lowercased — the same key the unique index uses, so a caller
 * comparing against it sees the same "already tracked" answer the insert would.
 */
export function loadExistingUrls(db: DatabaseSync): Set<string> {
    const rows = db.prepare("SELECT lower(repo_url) AS url FROM repos").all() as unknown as { url: string }[]
    return new Set(rows.map((r) => r.url))
}

/**
 * Inserts every record that is not already tracked, in one `BEGIN IMMEDIATE`
 * transaction, and returns how many rows were actually written.
 *
 * Throws — writing nothing — if any record's `stars` is unusable or any row violates a
 * constraint, so a batch is all-or-nothing.
 */
export function insertRepos(db: DatabaseSync, records: RepoRecord[], nowIso: string): number {
    // Converted before BEGIN IMMEDIATE so a bad value never takes the write lock.
    const values = toValues(records, nowIso)
    return tx(db, () => runInserts(db, values))
}

/**
 * `insertRepos` without the transaction, for a caller that already holds one.
 *
 * Exists for `src/tests/fixtures/concurrent-insert.ts`, which must hold a single write
 * lock across all of its inserts to prove the two processes really contend; `tx` cannot
 * nest.
 */
export function insertReposWithinTx(db: DatabaseSync, records: RepoRecord[], nowIso: string): number {
    return runInserts(db, toValues(records, nowIso))
}

function toValues(records: RepoRecord[], nowIso: string): InsertValues[] {
    return records.map((r) => [
        r.repo_author,
        r.repo_name,
        r.repo_url,
        // "" -> NULL, and anything non-numeric throws here rather than being bound as
        // NaN, which SQLite would silently store as NULL.
        starsToDb(r.stars, r.repo_url),
        r.postid,
        r.description,
        r.domain,
        r.subdomain,
        r.repo_type,
        r.language,
        r.platforms,
        r.targets,
        r.is_resource_list,
        nowIso,
    ])
}

function runInserts(db: DatabaseSync, values: InsertValues[]): number {
    const stmt = db.prepare(INSERT_SQL)
    let inserted = 0
    for (const v of values) {
        // DatabaseSync has no `.changes` property (it is undefined), and
        // `lastInsertRowid` is stale after a DO NOTHING — sum the per-run changes.
        inserted += Number(stmt.run(...v).changes)
    }
    return inserted
}
