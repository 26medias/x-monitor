# SQLite as the store — design

Date: 2026-08-02
Status: reviewed (spec gate passed, findings incorporated)
Supersedes the storage half of `2026-08-02-gh-stats-refresh-design.md`. That spec's domain
requirements (failure classification, staleness ordering, gone/archived semantics,
coverage-based health metric) survive unchanged for phase 2.

## Why

`data/github-repos.csv` is the sole copy of 7,455 discovered repos, rewritten in full by a
long-lived `discover` process every ~15 minutes and published daily. Two review gates on the
stats-refresher plan produced 9 blocking issues; 6 were artifacts of storing the data in a flat
file, not of the feature:

| Blocker | Under SQLite |
|---|---|
| Two writers after a lock TOCTOU | WAL + `BEGIN IMMEDIATE` |
| Concurrency test cannot prove the lock | the primitive is the library's, not ours |
| 13-name header over 18-field rows | schema lives in the DB |
| Merge deletes duplicate rows | `UPDATE … WHERE id = ?` |
| Future schema changes need a data migration | `ALTER TABLE ADD COLUMN` |
| Whole-file rewrite on every append | row-level writes |

The decisive argument: the CSV design required *every* writer to be correct forever, including
ones not yet written. SQLite moves that invariant into a library that is correct by
construction. The lock was written once and was wrong.

Two claims deliberately **not** made: the daily-backup-overwrites-itself bug is a *policy* fix
(skip if today's snapshot exists) that `VACUUM INTO` does not grant for free; and the one-time
CSV→SQLite import still needs full field-by-field proof — `ALTER TABLE` only helps later.

**The honest counter-argument:** this trades a greppable text file for an opaque binary on a box
with observed power cuts, where a corrupted page can cost the whole file rather than just the
tail. It is answered by `synchronous=FULL`, `VACUUM INTO` snapshots, and the daily plain-text
CSV pushed off-box to GCS — but it is a real trade, not a free win.

## Goal

Make SQLite the source of truth. The CSV becomes a **derived artifact** exported at publish
time, so `index.html`, `deploy.sh`'s upload and the awesome build do not change.

## Non-goals

The stats refresher, any change to public output, any change to classification, normalising
`postid`.

## Context

| Fact | Value |
|---|---|
| Rows | 7,455; 7,455 distinct `repo_url`; 0 duplicates; 0 blanks (measured) |
| Box Node | 22.22.1 — `node:sqlite` verified working. Laptop 24.10.0 |
| `discover` | **long-lived process**, `--timer 15` loops in-process; `scp` does not change running code |
| `deploy.sh` | builds catalog → **`git push` to public `github.com/26medias/awesome-ai-repos`** (line 29) → uploads `index.html` and the raw CSV to GCS (line 39) |
| `build:awesome` | `cleanGeneratedDir` **deletes** generated markdown before writing |
| Site | PapaParse `header: true` — column **names** are a public contract |

## Design

### 1. Schema

```sql
CREATE TABLE repos (
    id              INTEGER PRIMARY KEY,      -- rowid; monotonic for appends, no AUTOINCREMENT
    repo_author     TEXT NOT NULL,
    repo_name       TEXT NOT NULL,
    repo_url        TEXT NOT NULL,
    stars           INTEGER CHECK (stars IS NULL OR typeof(stars) = 'integer'),
    postid          TEXT NOT NULL DEFAULT '',
    description     TEXT NOT NULL DEFAULT '',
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
    gone_at         TEXT
);
CREATE UNIQUE INDEX repos_url_unique ON repos (lower(repo_url));
PRAGMA user_version = 1;
```

`CHECK (typeof(stars))` is required because INTEGER affinity is a *preference*: binding a
non-numeric string stores it as TEXT and would survive both the import and the verification.

A surrogate key rather than `PRIMARY KEY(repo_url)`: duplicates are zero today but *reachable* —
`discover-repos.ts:152` builds its dedupe key from the link's owner/name while line 222 stores
GitHub's canonical URL, so canonicalisation can produce a second row. A hard PK would crash
discover; a unique index plus explicit upsert makes it a decision.

**The exported CSV keeps exactly 13 columns.** The phase-2 columns are declared in the schema
but stay out of `CSV_COLUMNS`, so the post-migration export is byte-identical to today's file
apart from the 8 known short rows. Adding them later becomes a deliberate, reviewable header
change rather than a side effect.

### 2. Two types

`RepoRow` (DB shape, 20 fields, `stars: number | null`) and `RepoRecord` (the 13-field,
all-string **export contract**), with one `rowToRecord()` between them. Conflating these is what
kept biting in the CSV design.

### 3. Concurrency

`journal_mode=WAL`, `synchronous=FULL` (fanless box), `busy_timeout=5000` **on every
connection** — it is per-connection and defaults to 0, so readers and the export need it too.
5000 rather than 10000 because `DatabaseSync` is synchronous and a contended write blocks the
event loop inside the Playwright-driving discover process.

**Invariant to write down:** reads run in autocommit; writes always `BEGIN IMMEDIATE`; never a
deferred transaction that later writes. `busy_timeout` does **not** apply to lock upgrades — a
deferred `BEGIN` that reads then writes gets `SQLITE_BUSY` immediately, bypassing the handler.

Still worth one test: two processes inserting concurrently both land, `ON CONFLICT DO NOTHING`
swallows nothing wanted, no `SQLITE_BUSY` is caught and discarded. Trivial and deterministic now.

### 4. Migration — one-shot, verified, refusing surprises

1. **Exactly one place creates the schema**: the migration. No `CREATE TABLE IF NOT EXISTS`
   anywhere else, and every other opener asserts `PRAGMA user_version = 1`.
2. Refuse if `SELECT count(*) FROM repos > 0` — makes a double-run or a discover-created DB loud.
3. Insert all rows in file order, one transaction. Fail on any `stars` not matching `^\d*$`
   rather than coercing.
4. **Verify by field value, not bytes.** `csvEscape` quotes only when needed, so a
   source field quoted unnecessarily round-trips to different bytes with the same value; the 8
   legacy short rows gain trailing commas by design. Byte equality would fail for benign
   reasons, and an operator who learns to wave through a red check is the real risk. Assert:
   field-value equality across all 13 columns × 7,455 rows; row count; and
   `count(DISTINCT lower(repo_url)) = 7455`. **Expected diff set: the 8 short rows** — that is
   what green looks like.
5. `PRAGMA integrity_check` before declaring success.

### 5. Export — the CSV stays the published artifact

`exportCsv(db, outPath)`: one `SELECT * FROM repos ORDER BY id` materialised in memory (~1.5 MB)
for a single consistent WAL snapshot, `PRAGMA integrity_check` first, written **directly to a
file** — never printed for shell redirection, since `node:sqlite` emits an `ExperimentalWarning`
and a stray `console.log` would corrupt a redirected artifact. NULL renders as `""`, never
`"null"`.

**Refuses to write** when the row count is 0, or has dropped >2% versus the file it replaces.

Shipped as `npm run export:csv -- --out <path>` from day one, because it is also the rollback
tool (§8).

### 6. `deploy.sh` — export at step 0

The export runs **before** `build:awesome`, not before the upload. Otherwise the catalog is
built from yesterday's CSV while the site gets today's data — two public artifacts from
different snapshots.

This is also the scope cut: `awesome/build.ts` and `awesome/data.ts` keep reading the CSV
unchanged, `loadRepoRecords` stays the single parse path, and its test suite is untouched.
Phase 1's diff is `discover-repos.ts` + `db.ts` + migration + export.

`deploy.sh` additionally checks the exported file's line count before `gcloud storage cp`.
`build:awesome` refuses to write when the dataset is empty or has shrunk >2% versus the previous
run — worth having permanently, independent of this migration.

### 7. Reads and writes

`discover-repos.ts`: `loadExistingUrls` → `SELECT lower(repo_url) FROM repos`; the append block →
`INSERT … ON CONFLICT(lower(repo_url)) DO NOTHING` inside `BEGIN IMMEDIATE`. The spill-to-pending
machinery is deleted — there is nothing to spill to.

`reclassify.ts` and `recheck-stars.ts` are **deleted in the same commit as the migration**. Both
write `data/github-repos.csv` directly; once that file is derived, their writes look successful
and are silently discarded by the next export — worse than today, where the write at least
persisted. `package.json` and CLAUDE.md's Commands block are updated in the same commit.

### 8. Backups and rollback

`VACUUM INTO 'data/backups/repos-YYYY-MM-DD.sqlite'`, **skipped if today's file exists**, keep 14.

**Standing rule: never file-copy the database.** A WAL-mode DB is three files
(`.sqlite`, `-wal`, `-shm`); copying the main file alone yields a stale or corrupt copy, and
copying all three under a live writer yields a torn one. Always `VACUUM INTO`.

The pre-migration CSV is frozen as `data/github-repos.pre-sqlite.csv` and copied off-box — if it
kept the original path, the first post-cutover export would overwrite the rollback artifact.

Rollback if verification fails after discover has restarted (shouldn't be reachable if §9 is
followed): stop discover, stop the publish timer,
`SELECT * FROM repos WHERE id > 7455` → append via `recordToCsvLine` to the frozen CSV, revert
code, restart. `npm run export:csv` exists so this is a command, not an improvisation at 2am.

### 9. Cutover

`discover` is long-lived, so shipping code changes nothing until restart. **Both** timers must be
down — `deploy.sh` pushes publicly to GitHub and overwrites the only off-box CSV, and
`cleanGeneratedDir` deletes the catalog before rewriting it, so a publish against a half-migrated
DB would delete the public catalog, commit it and push it.

Order: stop `x-monitor-discover` **and** mask `x-monitor-publish.timer` → verify both down and
nothing is writing → freeze the CSV off-box → ship code → migrate → verify → export and diff
against the frozen CSV (expect only the 8 short rows) → start discover → watch one full run →
unmask the publish timer → watch one publish.

## Settled during review

**node:sqlite over better-sqlite3.** The native module needs a toolchain on the fanless box and
is ABI-tied to the Node version — laptop 24 vs box 22 means a laptop-built module cannot run on
the box, forcing `npm rebuild` into the deploy path. That is a certain recurring failure source;
the experimental risk is bounded and only bites on a deliberate, supervised Node upgrade.
Conditions: pin the box's Node version, and confine every `node:sqlite` call behind a thin
`src/db.ts` so switching is a one-file change. Restrict usage to the Node-22 API subset — the
laptop's Node 24 has methods the box lacks.

**`engines` must move to `>=22.5`** (currently `>=20`, now false), with a runtime version
assertion at DB open so a wrong Node fails clearly rather than with `Cannot find module`.

**`stars` stays nullable; nothing downstream changes.** `parseStars("")` already returns 0 and
`MIN_STARS = 10` already excludes those rows, so NULL and 0 are indistinguishable downstream.
Add a test pinning `parseStars("") === 0`.

**Export target stays `data/github-repos.csv`** (keeps `deploy.sh` and `build.ts` unchanged);
the rollback artifact is the separately-named frozen copy.

**One table.** Multi-post attribution is feature work and would change
`ON CONFLICT DO NOTHING` semantics. A single `postid` column blocks a later `repo_posts` table
at zero cost.

**Pin `CSV_HEADER` against a hardcoded literal in a test.** Once the header is generated from
`CSV_COLUMNS`, a rename silently breaks the site with no on-disk artifact to notice it in; the
test becomes the forcing function.

`.gitignore` must cover `*.sqlite-wal` / `*.sqlite-shm`, not just `data/`.
