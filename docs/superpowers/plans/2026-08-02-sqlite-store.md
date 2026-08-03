# SQLite Store Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.
> **Executed via the Workflow tool (anvil step 4). Deployment is NOT part of this plan.**

**Goal:** Make SQLite the source of truth for 7,455 discovered repos; the CSV becomes a derived artifact exported at publish time.

**Architecture:** One `repos` table behind a thin `src/db.ts` (WAL, `synchronous=FULL`, per-connection `busy_timeout`, `user_version` assertion). A one-shot verified migration imports the CSV. `deploy.sh` exports the CSV at step 0 so both public artifacts come from identical bytes; the awesome build keeps reading the CSV unchanged.

**Tech Stack:** TypeScript (ESM, `tsx`), vitest, `node:sqlite` (Node ≥22.5).

## Global Constraints

Every task's requirements implicitly include this section.

- 1 tab = 4 spaces. Tests in `src/tests/**/*.test.ts`. `npx vitest run` and `npx tsc --noEmit` must pass after every task.
- **`DB_PATH` is `data/repos.sqlite`**, exported as a constant from `src/db.ts`. Never hardcode it anywhere else.
- `data/github-repos.csv` holds 7,455 irreplaceable rows. **Nothing may write it except `exportCsv`.**
- **Only the migration creates schema.** No `CREATE TABLE IF NOT EXISTS` anywhere else. Every other opener asserts `PRAGMA user_version = 1`.
- Reads run in autocommit; writes always `BEGIN IMMEDIATE`. Never a deferred transaction that later writes — `busy_timeout` does not apply to lock upgrades.
- **`stars` parsing rule** (measured, non-obvious): the column is `INTEGER CHECK (stars IS NULL OR typeof(stars)='integer')`. Binding `""` **throws**, and the 8 legacy rows have `stars = ""`. Binding `NaN` is **silently stored as NULL**. Therefore: `stars === "" ? null : Number(stars)`, and **reject `Number.isNaN(n)` explicitly with an error naming the row**. Never rely on the CHECK to catch bad input.
- **Counting inserts:** `DatabaseSync` has **no `.changes` property** (verified — it is `undefined`). Sum `stmt.run(...).changes` per execution. `lastInsertRowid` is stale after a DO-NOTHING conflict; never use it as an insertion signal.
- Use only the Node 22 `node:sqlite` API subset (`DatabaseSync`, `prepare`, `all`, `get`, `run`, `exec`). The laptop runs Node 24 and has methods the box lacks.
- The exported CSV keeps exactly the current 13 `CSV_COLUMNS`. Phase-2 columns exist in the schema but are never exported.
- **Deployment atomicity:** the migration, Task 4 (publish guards) and Task 5 (discover→DB) form **one deployment unit**. "Commit after each task" is not a licence to deploy a prefix. The branch ships whole, per Task 8.
- Commit after each task. Do not push. Do not deploy.

---

### Task 1: `src/db.ts` — the only place that touches `node:sqlite`

**Files:** Create `src/db.ts`; Test `src/tests/db.test.ts`

**Produces:**
```typescript
export const SCHEMA_VERSION = 1
export const DB_PATH = "data/repos.sqlite"                                        // relative to repo root
export function openDb(path: string, opts?: { create?: boolean }): DatabaseSync    // asserts user_version unless create
export function tx<T>(db: DatabaseSync, fn: () => T): T                            // BEGIN IMMEDIATE / COMMIT / ROLLBACK
export function assertNodeVersion(version?: string): void                          // throws below 22.5
```

- [ ] **Step 1: Write the failing tests**

```typescript
it("refuses a database that has not been migrated", () => {
    const f = join(mkdtempSync(join(tmpdir(), "db-")), "x.sqlite")
    const raw = new DatabaseSync(f); raw.exec("CREATE TABLE t (a)"); raw.close()
    expect(() => openDb(f)).toThrow(/user_version|migrat/i)
})

it("names the missing file rather than reporting a version mismatch", () => {
    expect(() => openDb(join(tmpdir(), "definitely-absent.sqlite"))).toThrow(/not found|migrate/i)
})

it("sets WAL, synchronous=FULL and a non-zero busy_timeout on a file database", () => {
    // Must be a FILE db: :memory: silently ignores journal_mode=WAL and reports "memory".
    const f = join(mkdtempSync(join(tmpdir(), "db-")), "x.sqlite")
    const db = openDb(f, { create: true })
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" })
    expect(db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 2 })
    // busy_timeout is per-connection and defaults to 0 — readers and the export need it too.
    expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 })
})

it("rolls back the whole transaction when the callback throws", () => {
    const db = openDb(":memory:", { create: true })
    db.exec("CREATE TABLE t (a INTEGER)")
    expect(() => tx(db, () => { db.prepare("INSERT INTO t VALUES (1)").run(); throw new Error("boom") })).toThrow("boom")
    expect(db.prepare("SELECT count(*) c FROM t").get()).toMatchObject({ c: 0 })
})

it("rejects Node below 22.5 and accepts the box's 22.22.1", () => {
    expect(() => assertNodeVersion("v22.4.0")).toThrow(/22\.5/)
    // DO NOT "simplify" this to parseFloat: parseFloat("22.22") === 22.22 < 22.5,
    // which would reject the production box's own Node. Compare major/minor as integers.
    expect(() => assertNodeVersion("v22.22.1")).not.toThrow()
    expect(() => assertNodeVersion("v24.10.0")).not.toThrow()
})
```

- [ ] **Step 2: Run and watch fail** — `npx vitest run src/tests/db.test.ts` → cannot resolve `../db.ts`.
- [ ] **Step 3: Implement.** `openDb` calls `assertNodeVersion()`; when `create` is false, `stat` the path first and throw ``database not found at ${path} — run npm run migrate:sqlite`` if absent. Open, then `PRAGMA journal_mode=WAL; synchronous=FULL; busy_timeout=5000`. For file databases assert `journal_mode === "wal"` (skip for `:memory:`). When `create` is false, read `PRAGMA user_version` and throw unless it equals `SCHEMA_VERSION`. `tx` wraps `BEGIN IMMEDIATE`/`COMMIT`, `ROLLBACK` on throw, rethrows. `assertNodeVersion` parses major and minor as **integers**.
- [ ] **Step 4: Run tests + typecheck.**
- [ ] **Step 5: Commit** — `feat(db): node:sqlite wrapper with WAL, pragmas and version assertions`

---

### Task 2: Schema and verified migration

**Files:** Create `src/schema-sql.ts`, `src/migrate-to-sqlite.ts`; Modify `package.json`; Test `src/tests/migrate-to-sqlite.test.ts`

**Consumes** Task 1. **Produces:**
```typescript
export const REPOS_SCHEMA: string
export interface RepoRow {
    id: number; repo_author: string; repo_name: string; repo_url: string; stars: number | null
    postid: string; description: string; domain: string; subdomain: string; repo_type: string
    language: string; platforms: string; targets: string; is_resource_list: string
    created_at: string
    forks: number | null; pushed_at: string | null; archived: string | null
    stats_checked_at: string | null; missing_since: string | null; gone_at: string | null
}
export function rowToRecord(row: RepoRow): RepoRecord     // 20-field DB shape -> 13-field export contract
export function importCsv(db: DatabaseSync, csv: string, nowIso: string): number
export function verifyImport(db: DatabaseSync, csv: string): { ok: boolean; mismatches: string[]; rows: number }
```

`REPOS_SCHEMA` is the spec §1 DDL verbatim: all 20 columns (including `created_at TEXT NOT NULL`), `CHECK (stars IS NULL OR typeof(stars) = 'integer')`, `CHECK (description NOT LIKE '%' || char(10) || '%')` — because `awesome/data.ts` splits on `\n` before parsing, so one newline in an LLM description corrupts the whole build — `CREATE UNIQUE INDEX repos_url_unique ON repos (lower(repo_url))`, and `PRAGMA user_version = 1`.

- [ ] **Step 1: Write the failing tests**

```typescript
const row = (url: string, stars = "10") => `a,b,${url},${stars},1,"d",Code,Other,Library,TS,Linux,Generic,false`

it("imports every row and verifies by field value", () => {
    const db = freshDb()
    const csv = `${CSV_HEADER}\n${row("https://github.com/a/b")}\n${row("https://github.com/c/d")}\n`
    expect(importCsv(db, csv, NOW)).toBe(2)
    expect(verifyImport(db, csv)).toMatchObject({ ok: true, rows: 2 })
})

it("imports a legacy short row, storing its empty stars as NULL", () => {
    const db = freshDb()
    // Binding "" into the INTEGER column throws CHECK constraint failed — the 8 legacy
    // rows all look like this, so the conversion is what makes the migration possible.
    const csv = `${CSV_HEADER}\na,b,https://github.com/a/b,,1,"d",Code,Other,Library,TS\n`
    importCsv(db, csv, NOW)
    expect(db.prepare("SELECT stars FROM repos").get()).toMatchObject({ stars: null })
    expect(verifyImport(db, csv)).toMatchObject({ ok: true, mismatches: [] })
})

it("preserves a description containing commas and quotes", () => {
    const db = freshDb()
    const csv = `${CSV_HEADER}\na,b,https://github.com/a/b,10,1,"x, ""y"" z",Code,Other,Library,TS,Linux,Generic,false\n`
    importCsv(db, csv, NOW)
    expect(db.prepare("SELECT description d FROM repos").get()).toMatchObject({ d: 'x, "y" z' })
    expect(verifyImport(db, csv).ok).toBe(true)
})

it("refuses to import into a non-empty table", () => {
    const db = freshDb()
    importCsv(db, `${CSV_HEADER}\n${row("https://github.com/a/b")}\n`, NOW)
    // Catches a double-run, and a DB that discover created first.
    expect(() => importCsv(db, `${CSV_HEADER}\n${row("https://github.com/c/d")}\n`, NOW)).toThrow(/not empty/i)
})

it("rejects a non-numeric stars value instead of storing NULL", () => {
    // Value must contain no comma, or it would split into extra CSV fields and the
    // resulting error would be about field count, not stars.
    const db = freshDb()
    // Number("abc") is NaN, and binding NaN is silently stored as NULL — so this must
    // be rejected explicitly rather than left to the CHECK constraint.
    expect(() => importCsv(db, `${CSV_HEADER}\n${row("https://github.com/a/b", "abc")}\n`, NOW)).toThrow(/stars/i)
})

it("refuses duplicate URLs differing only by case", () => {
    const db = freshDb()
    const csv = `${CSV_HEADER}\n${row("https://github.com/A/b")}\n${row("https://github.com/a/B")}\n`
    expect(() => importCsv(db, csv, NOW)).toThrow()
})

it("reports a field mismatch instead of passing on row count alone", () => {
    const db = freshDb()
    const csv = `${CSV_HEADER}\n${row("https://github.com/a/b")}\n`
    importCsv(db, csv, NOW)
    db.prepare("UPDATE repos SET description = 'tampered'").run()
    const v = verifyImport(db, csv)
    expect(v.ok).toBe(false)
    expect(v.mismatches[0]).toMatch(/description/)
})
```

- [ ] **Step 2: Run and watch fail.**
- [ ] **Step 3: Implement.** `importCsv`: throw if `count(*) > 0`; parse with `parseCsvLine`; pad short rows to 13; convert stars per the Global Constraint; insert in file order inside `tx()`; set `created_at = nowIso`. `verifyImport`: re-parse the CSV and compare **field values** for the 13 export columns across all rows via `rowToRecord`, returning mismatches as `"row <n>: <column>"`; also assert row count and `count(DISTINCT lower(repo_url))`.
- [ ] **Step 4: Write the CLI `main()`** — opens `DB_PATH` with `{ create: true }`, reads `data/github-repos.csv`, dry run by default and `--apply` to write, runs `PRAGMA integrity_check` after import, prints one JSON line `{rows, verified, mismatches, integrity}`, exits non-zero on any failure. Add `"migrate:sqlite": "tsx src/migrate-to-sqlite.ts"` to `package.json`.
- [ ] **Step 5: Run tests + typecheck. Commit** — `feat(db): schema and verified CSV import`

---

### Task 3: CSV export with anti-truncation guards

**Files:** Create `src/export-csv.ts`; Modify `package.json`; Test `src/tests/export-csv.test.ts`

**Consumes** Tasks 1-2. **Produces:** `exportCsv(db: DatabaseSync, outPath: string, opts?: { minRatio?: number }): Promise<number>` **and a CLI entry point** (Step 4).

- [ ] **Step 1: Write the failing tests**

```typescript
it("writes every row in id order with the exact public header", async () => {
    const out = join(tmp(), "out.csv")
    expect(await exportCsv(seeded(3), out)).toBe(3)
    const lines = readFileSync(out, "utf8").trim().split("\n")
    expect(lines[0]).toBe(CSV_HEADER)
    expect(lines).toHaveLength(4)
})

it("renders NULL as an empty field, never the string null", async () => {
    const db = seeded(1); db.prepare("UPDATE repos SET stars = NULL").run()
    const out = join(tmp(), "out.csv")
    await exportCsv(db, out)
    expect(parseCsvLine(readFileSync(out, "utf8").trim().split("\n")[1])[3]).toBe("")
})

it("refuses to write an empty export", async () => {
    const out = join(tmp(), "out.csv"); writeFileSync(out, `${CSV_HEADER}\nexisting\n`)
    // deploy.sh uploads unconditionally, so a valid-but-empty file would destroy the
    // only off-box copy with nothing having "failed".
    await expect(exportCsv(freshDb(), out)).rejects.toThrow(/empty|0 rows/i)
    expect(readFileSync(out, "utf8")).toContain("existing")
})

it("refuses when the row count collapses versus the file being replaced", async () => {
    const out = join(tmp(), "out.csv")
    writeFileSync(out, `${CSV_HEADER}\n${Array.from({ length: 100 }, (_, i) => `r${i}`).join("\n")}\n`)
    await expect(exportCsv(seeded(50), out)).rejects.toThrow(/shrink|ratio/i)
})

it("exports only the 13 public columns, not the phase-2 ones", async () => {
    const out = join(tmp(), "out.csv")
    await exportCsv(seeded(1), out)
    expect(parseCsvLine(readFileSync(out, "utf8").trim().split("\n")[0])).toHaveLength(13)
})
```

- [ ] **Step 2: Run, watch fail, implement.** `PRAGMA integrity_check` first; one `SELECT * FROM repos ORDER BY id` materialised in memory (a single consistent WAL snapshot; a paginated read could straddle a writer); build via `rowToRecord` + `recordToCsvLine`; count the existing file's data lines and throw if the new count is 0 or below `minRatio` (default 0.98) of it; write the file **directly** — never stdout, since `node:sqlite` emits an `ExperimentalWarning` and a redirect-based export is one stray write away from corruption.
- [ ] **Step 3: Pin the public contracts**

```typescript
it("keeps the public CSV header byte-for-byte", () => {
    // index.html maps by column NAME; renaming one silently breaks the site, and the
    // header is now generated, so this test is the only remaining witness.
    expect(CSV_HEADER).toBe("repo_author,repo_name,repo_url,stars,postid,description,domain,subdomain,repo_type,language,platforms,targets,is_resource_list")
})

it("still treats an empty stars field as 0 downstream", () => {
    // Why NULL stars need no downstream change: parseStars("") already yields 0 and
    // MIN_STARS = 10 already excludes those rows.
    expect(parseStars("")).toBe(0)
})
```

- [ ] **Step 4: Write the CLI entry point.** `src/export-csv.ts` must run as a script: parse `--out <path>` (default `data/github-repos.csv`), open `DB_PATH` via `openDb` (so `user_version` is asserted), call `exportCsv`, print one JSON line `{rows, out}`, exit non-zero if any guard trips. Add `"export:csv": "tsx src/export-csv.ts"` to `package.json`. **Without this, `npm run export:csv` in `deploy.sh` silently no-ops and the publish uses a stale CSV forever.**
- [ ] **Step 5: Run tests + typecheck. Commit** — `feat(db): guarded CSV export with CLI`

---

### Task 4: Publish pipeline guards

Deliberately **before** the discover switch: this task fails loudly and harmlessly on its own, and its build guard protects the public GitHub push regardless of SQLite.

**Files:** Modify `src/awesome/build.ts`, `deploy.sh`; Test `src/tests/awesome-build.test.ts`

**Produces:** `assertPublishable(ds: Dataset): void` exported from `src/awesome/build.ts`.

- [ ] **Step 1: Write the failing test**

```typescript
it("refuses to publish an empty dataset", () => {
    // cleanGeneratedDir deletes the generated markdown, and deploy.sh then commits
    // and pushes the result to a PUBLIC repo — so an empty dataset publishes a
    // deletion. Guard runs before any file is touched.
    expect(() => assertPublishable({ ...emptyDataset(), tools: [] })).toThrow(/empty/i)
    expect(() => assertPublishable(datasetWith(10))).not.toThrow()
})
```

- [ ] **Step 2: Implement.** `assertPublishable` throws when `ds.tools.length === 0`. Call it in `main()` **immediately after `buildDataset`, before `buildAllPages`/`writeOut`** — the dataset is not in scope inside `writeOut`, whose signature is `writeOut(outDir: string, files: Map<string,string>)` and must not change. Shrink detection is `exportCsv`'s ratio guard, which operates on structured data; do not reverse-parse generated markdown.
- [ ] **Step 3: Modify `deploy.sh`.** Insert as **step 0**, before `build:awesome`:

```bash
echo "Exporting CSV from SQLite..."
npm run export:csv -- --out data/github-repos.csv

lines=$(wc -l < data/github-repos.csv)
if [ "$lines" -lt 7000 ]; then
    echo "ERROR: exported CSV has only $lines lines — refusing to publish." >&2
    exit 1
fi
```

Both public artifacts then come from identical bytes. (7000 is a floor for today's 7,455 rows; raise it as the corpus grows.)

- [ ] **Step 4: Run full suite + typecheck. Commit** — `feat(publish): export before build and refuse empty artifacts`

---

### Task 5: discover reads and writes the database

**Files:** Modify `src/discover-repos.ts`; Create `src/repos-repo.ts`, `src/tests/fixtures/concurrent-insert.ts`; Test `src/tests/repos-repo.test.ts`

**Consumes** Tasks 1-2. **Produces:** `loadExistingUrls(db: DatabaseSync): Set<string>` (lowercased), `insertRepos(db: DatabaseSync, records: RepoRecord[], nowIso: string): number` (rows actually inserted).

- [ ] **Step 1: Write the failing tests**

```typescript
it("returns the number of rows actually inserted", () => {
    const db = freshDb()
    // DatabaseSync has no .changes property (it is undefined) — sum stmt.run().changes.
    expect(insertRepos(db, [rec("https://github.com/a/b"), rec("https://github.com/A/B"), rec("https://github.com/c/d")], NOW)).toBe(2)
})

it("skips a repo already tracked under different casing", () => {
    const db = freshDb(); insertRepos(db, [rec("https://github.com/A/b")], NOW)
    expect(insertRepos(db, [rec("https://github.com/a/B")], NOW)).toBe(0)
    expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 1 })
})

it("inserts nothing if any row in the batch is invalid", () => {
    const db = freshDb()
    expect(() => insertRepos(db, [rec("https://github.com/a/b"), { ...rec("https://github.com/c/d"), stars: "abc" }], NOW)).toThrow()
    expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 0 })
})

it("lets a second process wait out a held write lock instead of failing", async () => {
    const f = join(tmp(), "c.sqlite"); freshDbAt(f)
    const fixture = fileURLToPath(new URL("./fixtures/concurrent-insert.ts", import.meta.url))
    const tsxBin = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url))
    const run = (tag: string) => new Promise<void>((res, rej) => {
        const p = spawn(tsxBin, [fixture, f, tag, "25"], { stdio: "inherit" })
        p.on("exit", (c) => (c === 0 ? res() : rej(new Error(`${tag} exited ${c}`))))
    })
    await Promise.all([run("a"), run("b")])
    expect(openDb(f).prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 50 })
}, 60000)
```

- [ ] **Step 2: Write the fixture** `src/tests/fixtures/concurrent-insert.ts`: open the DB via `openDb`, then insert all 25 uniquely-tagged rows inside **one** `tx()` with a ~300ms busy-wait inside the transaction, so the two processes provably contend and one must wait on `busy_timeout`. **Throw on any error** — a swallowed `SQLITE_BUSY` must fail the test, and this is the only real check that `busy_timeout` is non-zero.
- [ ] **Step 3: Run, watch fail, implement.** `insertRepos` runs inside `tx()` with `INSERT … ON CONFLICT(lower(repo_url)) DO NOTHING`, summing `stmt.run(...).changes`. Convert `stars` per the Global Constraint.
- [ ] **Step 4: Rewire `discover-repos.ts`.** Replace `loadExistingUrls(csvPath)` and the whole read-append-write block (`:236-247`) with `openDb(DB_PATH)` + `insertRepos`. Remove imports that become unused.
- [ ] **Step 5: Run full suite + typecheck. Commit** — `feat(discover): read and write repos through SQLite`

---

### Task 6: Delete the CSV-era writers

Both write `data/github-repos.csv` directly. Once it is derived, their writes look successful and are silently discarded by the next export — worse than today, where the write at least persisted.

**Files:** Delete `src/recheck-stars.ts`, `src/tests/recheck-stars.test.ts`, `src/reclassify.ts`; Modify `package.json`, `CLAUDE.md`, `.gitignore`

- [ ] **Step 1:** `git rm` the three files.
- [ ] **Step 2:** In `package.json`, remove the `"reclassify"` and `"recheck"` scripts and set `"engines": { "node": ">=22.5" }` (currently `">=20"`, now false).
- [ ] **Step 3:** In `CLAUDE.md`, drop the `npm run reclassify` line from Commands, add `npm run migrate:sqlite` and `npm run export:csv`, and rewrite the `csv.ts` bullet to describe it as the CSV **export contract** rather than the store.
- [ ] **Step 4:** Add to `.gitignore`: `data/*.sqlite`, `data/*.sqlite-wal`, `data/*.sqlite-shm`, `data/backups/`.
- [ ] **Step 5:** Run full suite + typecheck. Commit — `chore: remove CSV-era writers superseded by the SQLite store`

---

### Task 7: Daily backups

**Files:** Create `src/backup-db.ts`; Test `src/tests/backup-db.test.ts`

**Produces:** `backupDb(db: DatabaseSync, dir: string, todayIso: string, keep: number): string | null` — path written, or `null` if today's snapshot exists.

- [ ] **Step 1: Write the failing tests**

```typescript
it("writes one snapshot per day and skips the second call", () => {
    const db = seeded(2), dir = tmp()
    expect(backupDb(db, dir, "2026-08-02", 14)).toContain("repos-2026-08-02.sqlite")
    // Called before every write, an unconditional backup overwrites a good snapshot
    // with a corrupted one within minutes — the bug this replaces.
    expect(backupDb(db, dir, "2026-08-02", 14)).toBeNull()
})

it("keeps only the newest N snapshots", () => {
    const db = seeded(1), dir = tmp()
    for (const d of ["2026-07-30", "2026-07-31", "2026-08-01", "2026-08-02"]) backupDb(db, dir, d, 2)
    expect(readdirSync(dir).sort()).toEqual(["repos-2026-08-01.sqlite", "repos-2026-08-02.sqlite"])
})

it("produces a readable database, not a torn file copy", () => {
    // A WAL database is three files; copying the main one yields a stale or corrupt
    // copy. VACUUM INTO is the only safe snapshot.
    const p = backupDb(seeded(3), tmp(), "2026-08-02", 14)!
    expect(openDb(p).prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 3 })
})
```

- [ ] **Step 2: Run, watch fail, implement** using `VACUUM INTO`. Never a file copy.
- [ ] **Step 3: Run tests + typecheck. Commit** — `feat(db): daily VACUUM INTO snapshots`

---

### Task 8: Cutover runbook

**Files:** Create `deploy/SQLITE-CUTOVER.md`

- [ ] **Step 1: Write the runbook** in this exact order, with the reason for each stop:
  1. `systemctl --user list-units --type=service | grep x-monitor` — identify the discover unit by its real name, then stop it. It is a **long-lived process**; shipping code does not change what is running. Re-check that it is inactive.
  2. `systemctl --user list-timers --all` — identify the publish timer **by its real name**, mask it, then re-run `list-timers` and confirm it shows masked. **`systemctl --user mask` on a nonexistent unit succeeds silently**, so a hardcoded name would give a green check while the 10:00 job still fires. `deploy.sh` `git push`es the catalog to a **public** repo and overwrites the only off-box CSV.
  3. Confirm nothing holds `data/`.
  4. Freeze the pre-migration CSV as `data/github-repos.pre-sqlite.csv` and copy it off-box. It must not share the export path, or the first publish overwrites the rollback artifact.
  5. `scp` the code.
  6. `npm run migrate:sqlite` → inspect the JSON → `npm run migrate:sqlite -- --apply`.
  7. `npm run export:csv -- --out /tmp/check.csv`, then `diff /tmp/check.csv data/github-repos.pre-sqlite.csv`.
     **Expected green is both of these at once:** `verifyImport` reports **0 mismatches** (it compares field *values*) **and** the diff shows **exactly 8 changed lines** (the legacy short rows gaining trailing commas, a *byte* difference). These are not contradictory. Anything else — stop.
  8. Start discover; watch one full run insert rows.
  9. Unmask the publish timer; watch one publish complete.
- [ ] **Step 2: Document the standing rules.**
  - **Never file-copy the database.** WAL means three files (`.sqlite`, `-wal`, `-shm`); copying the main file alone is stale or corrupt, copying all three under a live writer is torn. Always `VACUUM INTO`.
  - **Rollback:** stop discover, mask the publish timer, `npm run export:csv -- --out data/github-repos.csv`, revert the code, restart both. One command — the shrink guard passes at ratio ≈ 1.0.
- [ ] **Step 3: Commit** — `docs(deploy): SQLite cutover runbook`

---

## Self-review

**Spec coverage:** §1→T2, §2→T2, §3→T1+T5, §4→T2, §5→T3, §6→T4, §7→T5+T6, §8→T7+T8, §9→T8. Settled items: node:sqlite behind `db.ts`→T1; engines→T6; `parseStars("")`→T3 Step 3; export path→T4; `CSV_HEADER` pin→T3 Step 3; `.gitignore`→T6; newline CHECK→T2 schema.

**Placeholders:** none. Each task names every file, entry point and signature it must produce without depending on another task's prose.

**Type consistency:** `RepoRow`/`rowToRecord` defined in T2, consumed by T3 (export) and T5 (insert). `openDb`/`tx`/`DB_PATH` from T1 used identically in T2, T3, T5, T7. `RepoRecord`/`CSV_COLUMNS` remain the unchanged 13-field export contract throughout.

**Ordering:** T4 precedes T5 deliberately. T5 alone would be the one prefix that breaks the live system *quietly* — discover writing to SQLite while the publish keeps uploading a frozen CSV, with no diff, no error and no signal. T4 alone fails loudly and harmlessly.
