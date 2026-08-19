// src/schema-sql.ts
//
// The `repos` schema and the mapping from a stored row to the public export
// contract. The DDL below is executed in exactly TWO places — the initial migration
// (`src/migrate-to-sqlite.ts`, which creates the whole current schema) and the v1 -> v2
// upgrade (`src/migrate-history.ts`, which execs `HISTORY_SCHEMA` alone). Every other
// opener asserts `PRAGMA user_version` instead of creating anything, so a typo in a
// second copy of the schema can never produce a subtly different table.
import type { RepoRecord } from "./csv.ts"

/** Name of the stats history table. Never spell it out at a call site. */
export const HISTORY_TABLE = "repo_stats_history"

/**
 * History as validity intervals, not point observations.
 *
 * On a confirmed 200: no prior row -> INSERT (`first = last = now`); values equal to the
 * latest row -> `UPDATE last_seen_at = now`; values differ -> INSERT a new row. A gap
 * between row N's `last_seen_at` and row N+1's `first_seen_at` is therefore an explicit
 * unobserved window rather than a flat line a chart would draw as "unchanged".
 *
 * Exported on its own because `migrate-history.ts` applies exactly this fragment to an
 * existing v1 database; `REPOS_SCHEMA` below embeds it for a database created from scratch.
 *
 * `REFERENCES repos(id)` is only enforced because `openDb` sets `PRAGMA foreign_keys = ON`.
 */
export const HISTORY_SCHEMA = `
CREATE TABLE ${HISTORY_TABLE} (
    id            INTEGER PRIMARY KEY,
    repo_id       INTEGER NOT NULL REFERENCES repos(id),
    first_seen_at TEXT NOT NULL,   -- UTC ISO: value first observed
    last_seen_at  TEXT NOT NULL,   -- UTC ISO: value most recently confirmed
    stars         INTEGER,
    forks         INTEGER
);
CREATE INDEX repo_stats_history_repo_time ON ${HISTORY_TABLE} (repo_id, first_seen_at);
`

/** A history row as stored. `id` is the row's own key, not `repo_id`. */
export interface HistoryRow {
    id: number
    repo_id: number
    first_seen_at: string
    last_seen_at: string
    stars: number | null
    forks: number | null
}

/**
 * The full current schema, including the `user_version` stamp that `openDb` asserts.
 *
 * The two CHECK constraints are load-bearing:
 *
 *  - `typeof(stars)` — INTEGER affinity is a *preference*, not a constraint: binding a
 *    non-numeric string stores it as TEXT and would survive both the import and the
 *    verification. (It still cannot catch a bound NaN, which SQLite stores as NULL;
 *    `importCsv` rejects those explicitly.)
 *  - `description NOT LIKE '%\n%'` — `awesome/data.ts` splits the exported CSV on "\n"
 *    before parsing, so a single newline in an LLM-written description corrupts every
 *    row after it in the published catalog.
 *
 * The last six columns are written by the stats refresher. They are deliberately absent
 * from `CSV_COLUMNS` so the exported file keeps its current 13-column public header.
 *
 * A database created from this constant is already at v2, so `migrateHistory` reports
 * `already-current` for it — only stores created before the history table need the
 * upgrade path.
 *
 * `last_attempt_at` is when a repo was last *asked about* with no determinate answer
 * (rate-limited or transient), as opposed to `stats_checked_at`, which means the stats were
 * actually READ. Keeping them separate is what lets selection demote a failing row without
 * `coverage_checked` claiming a read that never happened.
 *
 * ⚠ Keep every column's comment on the column's OWN line. `ALTER TABLE ... DROP COLUMN`
 * re-parses this stored text, and a standalone comment line above a dropped column is left
 * dangling, failing with "incomplete input" — which would break the down-migration that is
 * the primary rollback for a schema bump.
 */
export const REPOS_SCHEMA = `
CREATE TABLE repos (
    id              INTEGER PRIMARY KEY,      -- rowid; monotonic for appends, no AUTOINCREMENT
    repo_author     TEXT NOT NULL,
    repo_name       TEXT NOT NULL,
    repo_url        TEXT NOT NULL,
    stars           INTEGER CHECK (stars IS NULL OR typeof(stars) = 'integer'),
    postid          TEXT NOT NULL DEFAULT '',
    description     TEXT NOT NULL DEFAULT '' CHECK (description NOT LIKE '%' || char(10) || '%'),
    domain          TEXT NOT NULL DEFAULT '',
    subdomain       TEXT NOT NULL DEFAULT '',
    repo_type       TEXT NOT NULL DEFAULT '',
    language        TEXT NOT NULL DEFAULT '',
    platforms       TEXT NOT NULL DEFAULT '',
    targets         TEXT NOT NULL DEFAULT '',
    is_resource_list TEXT NOT NULL DEFAULT 'false',
    created_at      TEXT NOT NULL,            -- UTC ISO; synthetic (migration time) for imported rows
    -- reserved for phase 2; NULL until then, and NOT exported
    forks           INTEGER,
    pushed_at       TEXT,
    archived        TEXT,                     -- 'true' | 'false' | '' — matches is_resource_list's public convention
    stats_checked_at TEXT,
    missing_since   TEXT,
    gone_at         TEXT,
    last_attempt_at TEXT                    -- when we last ASKED and got no answer; see note above
);
CREATE UNIQUE INDEX repos_url_unique ON repos (lower(repo_url));
${HISTORY_SCHEMA}
PRAGMA user_version = 3;
`

/** A row as stored. `RepoRecord` (13 all-string fields) is the export contract. */
export interface RepoRow {
    id: number
    repo_author: string
    repo_name: string
    repo_url: string
    stars: number | null
    postid: string
    description: string
    domain: string
    subdomain: string
    repo_type: string
    language: string
    platforms: string
    targets: string
    is_resource_list: string
    created_at: string
    forks: number | null
    pushed_at: string | null
    archived: string | null
    stats_checked_at: string | null
    missing_since: string | null
    gone_at: string | null
    last_attempt_at: string | null
}

/**
 * The export contract's `stars` string -> the column's `INTEGER | NULL`.
 *
 * Three measured behaviours make this non-obvious, and every writer needs all three:
 *  - binding `""` into the column THROWS (the 8 legacy CSV rows all look like that),
 *  - binding `NaN` is SILENTLY stored as NULL, so `Number("abc")` must be rejected
 *    here rather than left to the CHECK constraint, and
 *  - a value past `Number.MAX_SAFE_INTEGER` binds as REAL, which the CHECK then
 *    rejects with an error naming no row at all.
 *
 * `where` is whatever identifies the offending input to a human — `row 12`, a URL.
 */
export function starsToDb(raw: string, where: string): number | null {
    if (raw === "") return null
    if (!/^\d+$/.test(raw)) {
        throw new Error(`${where}: stars ${JSON.stringify(raw)} is not a non-negative integer`)
    }
    const n = Number(raw)
    if (Number.isNaN(n)) throw new Error(`${where}: stars ${JSON.stringify(raw)} is not a number`)
    if (!Number.isSafeInteger(n)) throw new Error(`${where}: stars ${JSON.stringify(raw)} is out of range`)
    return n
}

/**
 * Stored row -> the 13-field export contract. NULL `stars` renders as `""`, never
 * `"null"`; `parseStars("")` already yields 0 downstream, so nothing else changes.
 * The phase-2 columns are dropped here, which is what keeps them out of the CSV.
 */
export function rowToRecord(row: RepoRow): RepoRecord {
    return {
        repo_author: row.repo_author,
        repo_name: row.repo_name,
        repo_url: row.repo_url,
        stars: row.stars === null ? "" : String(row.stars),
        postid: row.postid,
        description: row.description,
        domain: row.domain,
        subdomain: row.subdomain,
        repo_type: row.repo_type,
        language: row.language,
        platforms: row.platforms,
        targets: row.targets,
        is_resource_list: row.is_resource_list,
    }
}
