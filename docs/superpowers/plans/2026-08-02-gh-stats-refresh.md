# GitHub Stats Refresh Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> **This plan is executed via the Workflow tool (anvil step 4).**

**Goal:** Refresh GitHub-owned stats for every tracked repo about once a day on LilBeast, spreading API load, without ever losing a row of the only copy of `data/github-repos.csv`.

**Architecture:** An hourly systemd timer runs a slice of the corpus ordered by staleness. All HTTP happens outside a PID-based O_EXCL lock; inside the lock the CSV is re-read, patched by row iteration, and written atomically (temp + fsync + rename). The discover loop adopts the same lock. Schema widening lands only after the reader is tolerant and the file is migrated.

**Tech Stack:** TypeScript (ESM, `tsx`), vitest, Node 20+ `node:fs/promises`, GitHub REST v3, systemd --user timers.

## Global Constraints

- Indentation: 1 tab = 4 spaces. Match surrounding style.
- Tests live in `src/tests/**/*.test.ts`; run with `npx vitest run`.
- `npx tsc --noEmit` must pass after every task.
- `data/github-repos.csv` is the sole copy of 7,451 rows, gitignored, on LilBeast only. Never delete rows. Never reorder rows. Preserve row count across any rewrite.
- `description`, `domain`, `subdomain`, `repo_type`, `platforms`, `targets`, `is_resource_list` are LLM-owned and must never be written by this feature.
- All timestamps written as UTC ISO-8601 via `toISOString()`.
- Commit after each task. Do not push. Do not deploy to LilBeast — deployment is a separate final task.

---

### Task 1: Make the CSV reader tolerant of short rows

Must land before any schema widening: `awesome/data.ts:37` currently drops rows with fewer than `CSV_COLUMNS.length` fields, so widening the schema first would make the 10:00 publish emit a near-empty site.

**Files:**
- Modify: `src/awesome/data.ts:31-42`
- Test: `src/tests/awesome-data.test.ts`

**Interfaces:**
- Produces: `loadRepoRecords(csvPath: string): Promise<RepoRecord[]>` — unchanged signature, now pads missing trailing fields with `""` instead of skipping the row.

- [ ] **Step 1: Write the failing test**

```typescript
it("keeps rows written before a column was added, padding the missing fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "csv-tolerant-"))
    const path = join(dir, "repos.csv")
    // A row one field short of the current schema — i.e. written before the last column existed.
    const short = CSV_COLUMNS.slice(0, -1).map((c) => (c === "stars" ? "42" : c)).join(",")
    writeFileSync(path, `${CSV_HEADER}\n${short}\n`)

    const rows = await loadRepoRecords(path)

    expect(rows).toHaveLength(1)
    expect(rows[0].stars).toBe("42")
    expect(rows[0][CSV_COLUMNS[CSV_COLUMNS.length - 1]]).toBe("")
    rmSync(dir, { recursive: true })
})
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run src/tests/awesome-data.test.ts`
Expected: FAIL — `expected [] to have length 1` (the row is skipped by the length gate).

- [ ] **Step 3: Remove the length gate**

In `loadRepoRecords`, delete the line `if (fields.length < CSV_COLUMNS.length) continue` and keep the existing `rec[col] = fields[i] ?? ""` padding. Skip only genuinely blank lines:

```typescript
for (const line of lines.slice(1)) {
    if (!line.trim()) continue
    const fields = parseCsvLine(line)
    const rec = {} as RepoRecord
    CSV_COLUMNS.forEach((col, i) => { rec[col] = fields[i] ?? "" })
    out.push(rec)
}
```

- [ ] **Step 4: Run the full suite**

Run: `npx vitest run && npx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/data.ts src/tests/awesome-data.test.ts
git commit -m "fix(awesome): pad short CSV rows instead of dropping them"
```

---

### Task 2: Locked, atomic CSV store

**Files:**
- Create: `src/csv-store.ts`
- Test: `src/tests/csv-store.test.ts`
- Create (test fixture): `src/tests/fixtures/lock-writer.ts`

**Interfaces:**
- Produces:
  - `withCsvLock<T>(dataDir: string, opts: { waitMs: number }, fn: () => Promise<T>): Promise<T | null>` — returns `null` if the lock could not be acquired within `waitMs`.
  - `writeCsvAtomic(csvPath: string, body: string): Promise<void>`
  - `backupCsv(csvPath: string, keep: number): Promise<void>`

- [ ] **Step 1: Write the failing lock tests**

```typescript
it("returns null rather than waiting forever when another live process holds the lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"))
    writeFileSync(join(dir, ".csv.lock"), JSON.stringify({ pid: process.pid, startedAtIso: new Date().toISOString() }))

    const result = await withCsvLock(dir, { waitMs: 200 }, async () => "ran")

    expect(result).toBeNull()
    rmSync(dir, { recursive: true })
})

it("breaks a lock whose owning process is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"))
    // PID 2^22 is above the default pid_max, so it cannot be live.
    writeFileSync(join(dir, ".csv.lock"), JSON.stringify({ pid: 4194304, startedAtIso: new Date().toISOString() }))

    const result = await withCsvLock(dir, { waitMs: 2000 }, async () => "ran")

    expect(result).toBe("ran")
    rmSync(dir, { recursive: true })
})

it("does NOT break a live lock no matter how old it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"))
    const old = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString()
    writeFileSync(join(dir, ".csv.lock"), JSON.stringify({ pid: process.pid, startedAtIso: old }))

    const result = await withCsvLock(dir, { waitMs: 200 }, async () => "ran")

    // Age must never be a reason to break: a legitimate run can take ~52 minutes.
    expect(result).toBeNull()
    rmSync(dir, { recursive: true })
})

it("releases the lock after the callback throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"))
    await expect(withCsvLock(dir, { waitMs: 200 }, async () => { throw new Error("boom") })).rejects.toThrow("boom")

    const second = await withCsvLock(dir, { waitMs: 200 }, async () => "ran")

    expect(second).toBe("ran")
    rmSync(dir, { recursive: true })
})
```

- [ ] **Step 2: Run and watch them fail**

Run: `npx vitest run src/tests/csv-store.test.ts`
Expected: FAIL — cannot resolve `../csv-store.ts`.

- [ ] **Step 3: Implement `csv-store.ts`**

```typescript
// src/csv-store.ts
import { open, readFile, writeFile, rename, unlink, mkdir, readdir, rm } from "node:fs/promises"
import { join, dirname, basename } from "node:path"

const LOCK = ".csv.lock"

interface LockInfo { pid: number; startedAtIso: string }

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true } catch { return false }
}

async function tryAcquire(lockPath: string): Promise<boolean> {
    try {
        const fh = await open(lockPath, "wx")
        await fh.writeFile(JSON.stringify({ pid: process.pid, startedAtIso: new Date().toISOString() } satisfies LockInfo))
        await fh.close()
        return true
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
        return false
    }
}

// Break ONLY when the owning process is dead. Age is never a reason: a legitimate
// refresh run can exceed any threshold, and unlinking a live lock lets two writers
// rewrite the file concurrently, which silently destroys rows.
async function breakIfDead(lockPath: string): Promise<void> {
    let info: LockInfo
    try {
        info = JSON.parse(await readFile(lockPath, "utf8")) as LockInfo
    } catch {
        return // unreadable or already gone; let the next acquire attempt decide
    }
    if (!info || typeof info.pid !== "number" || alive(info.pid)) return
    // rename() is atomic, so exactly one racer wins the right to break it.
    const claimed = `${lockPath}.dead.${process.pid}`
    try {
        await rename(lockPath, claimed)
        await unlink(claimed)
    } catch { /* another process won the break */ }
}

export async function withCsvLock<T>(dataDir: string, opts: { waitMs: number }, fn: () => Promise<T>): Promise<T | null> {
    const lockPath = join(dataDir, LOCK)
    const deadline = Date.now() + opts.waitMs
    let held = false
    while (Date.now() <= deadline) {
        if (await tryAcquire(lockPath)) { held = true; break }
        await breakIfDead(lockPath)
        if (await tryAcquire(lockPath)) { held = true; break }
        await new Promise((r) => setTimeout(r, 100))
    }
    if (!held) return null
    try {
        return await fn()
    } finally {
        await unlink(lockPath).catch(() => {})
    }
}

export async function writeCsvAtomic(csvPath: string, body: string): Promise<void> {
    // Temp file must sit on the same filesystem as the target or rename() throws EXDEV,
    // and must be unique per process or two writers collide on the temp file itself.
    const dir = dirname(csvPath)
    const tmp = join(dir, `.${basename(csvPath)}.${process.pid}.tmp`)
    const fh = await open(tmp, "w")
    try {
        await fh.writeFile(body)
        await fh.sync()
    } finally {
        await fh.close()
    }
    await rename(tmp, csvPath)
    const dh = await open(dir, "r")
    try { await dh.sync() } finally { await dh.close() }
}

export async function backupCsv(csvPath: string, keep: number): Promise<void> {
    let body: string
    try { body = await readFile(csvPath, "utf8") } catch { return }
    const dir = join(dirname(csvPath), "backups")
    await mkdir(dir, { recursive: true })
    const day = new Date().toISOString().slice(0, 10)
    await writeFile(join(dir, `github-repos-${day}.csv`), body, "utf8")
    const files = (await readdir(dir)).filter((f) => f.startsWith("github-repos-")).sort()
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
        await rm(join(dir, f), { force: true })
    }
}
```

- [ ] **Step 4: Run and watch them pass**

Run: `npx vitest run src/tests/csv-store.test.ts`
Expected: 4 passed.

- [ ] **Step 5: Write the two-process concurrency test**

This is the only test that proves the lock actually prevents lost rows.

Create `src/tests/fixtures/lock-writer.ts`:

```typescript
// Appends N rows to the CSV under the lock, re-reading inside the lock each time.
import { readFile } from "node:fs/promises"
import { withCsvLock, writeCsvAtomic } from "../../csv-store.ts"

const [dir, csvPath, tag, countStr] = process.argv.slice(2)
const count = parseInt(countStr, 10)
for (let i = 0; i < count; i++) {
    await withCsvLock(dir, { waitMs: 30000 }, async () => {
        const body = await readFile(csvPath, "utf8")
        await writeCsvAtomic(csvPath, `${body}${tag}-${i}\n`)
    })
}
```

Add to `src/tests/csv-store.test.ts`:

```typescript
it("loses no rows when two processes append concurrently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-conc-"))
    const csvPath = join(dir, "repos.csv")
    writeFileSync(csvPath, "header\n")
    const fixture = new URL("./fixtures/lock-writer.ts", import.meta.url).pathname

    const run = (tag: string) => new Promise<void>((resolve, reject) => {
        const p = spawn("npx", ["tsx", fixture, dir, csvPath, tag, "25"], { stdio: "ignore" })
        p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))))
    })
    await Promise.all([run("a"), run("b")])

    const lines = readFileSync(csvPath, "utf8").trim().split("\n")
    expect(lines).toHaveLength(51) // header + 25 + 25, nothing lost
    rmSync(dir, { recursive: true })
}, 60000)
```

- [ ] **Step 6: Run it**

Run: `npx vitest run src/tests/csv-store.test.ts`
Expected: 5 passed. If it reports fewer than 51 lines, the lock is broken — do not proceed.

- [ ] **Step 7: Commit**

```bash
git add src/csv-store.ts src/tests/csv-store.test.ts src/tests/fixtures/lock-writer.ts
git commit -m "feat(csv): PID-based lock and atomic writes for the shared CSV"
```

---

### Task 3: Make the discover loop use the lock

Without this the lock is decorative — discover still rewrites the whole file unguarded.

**Files:**
- Modify: `src/discover-repos.ts:236-247` (the append block) and its imports
- Test: `src/tests/discover-append.test.ts`

**Interfaces:**
- Consumes: `withCsvLock`, `writeCsvAtomic`, `backupCsv` from Task 2.
- Produces: `appendRows(dataDir: string, csvPath: string, rows: RepoRecord[], logger: { warn(m: string): void }): Promise<"written" | "spilled">` exported from `src/discover-repos.ts`.

- [ ] **Step 1: Write the failing test**

```typescript
it("spills new rows to pending-rows.csv rather than dropping them when the lock is held", async () => {
    const dir = mkdtempSync(join(tmpdir(), "append-"))
    const csvPath = join(dir, "repos.csv")
    writeFileSync(csvPath, `${CSV_HEADER}\n`)
    writeFileSync(join(dir, ".csv.lock"), JSON.stringify({ pid: process.pid, startedAtIso: new Date().toISOString() }))

    const result = await appendRows(dir, csvPath, [mkRecord("a", "b")], { warn: () => {} })

    expect(result).toBe("spilled")
    expect(readFileSync(join(dir, "pending-rows.csv"), "utf8")).toContain("a,b")
    // Ten minutes of scraping plus LLM spend must not be discarded.
    expect(readFileSync(csvPath, "utf8")).toBe(`${CSV_HEADER}\n`)
    rmSync(dir, { recursive: true })
})

it("writes pending rows on the next successful append", async () => {
    const dir = mkdtempSync(join(tmpdir(), "append-"))
    const csvPath = join(dir, "repos.csv")
    writeFileSync(csvPath, `${CSV_HEADER}\n`)
    writeFileSync(join(dir, "pending-rows.csv"), `${recordToCsvLine(mkRecord("old", "row"))}\n`)

    const result = await appendRows(dir, csvPath, [mkRecord("new", "row")], { warn: () => {} })

    expect(result).toBe("written")
    const body = readFileSync(csvPath, "utf8")
    expect(body).toContain("old,row")
    expect(body).toContain("new,row")
    expect(existsSync(join(dir, "pending-rows.csv"))).toBe(false)
    rmSync(dir, { recursive: true })
})
```

- [ ] **Step 2: Run and watch it fail**

Run: `npx vitest run src/tests/discover-append.test.ts`
Expected: FAIL — `appendRows` is not exported.

- [ ] **Step 3: Implement `appendRows` and call it from `runOnce`**

```typescript
export async function appendRows(
    dataDir: string,
    csvPath: string,
    rows: RepoRecord[],
    logger: { warn(m: string): void },
): Promise<"written" | "spilled"> {
    const pendingPath = join(dataDir, "pending-rows.csv")
    const result = await withCsvLock(dataDir, { waitMs: 5 * 60_000 }, async () => {
        let csv: string
        try {
            csv = await readFile(csvPath, "utf8")
            if (!csv.endsWith("\n")) csv += "\n"
        } catch {
            csv = CSV_HEADER + "\n"
        }
        let pending = ""
        try { pending = await readFile(pendingPath, "utf8") } catch { /* none */ }
        await backupCsv(csvPath, 14)
        await writeCsvAtomic(csvPath, csv + pending + rows.map(recordToCsvLine).join("\n") + "\n")
        await rm(pendingPath, { force: true })
        return "written" as const
    })
    if (result) return result
    logger.warn(`CSV locked — spilling ${rows.length} rows to ${pendingPath}`)
    await appendFile(pendingPath, rows.map(recordToCsvLine).join("\n") + "\n", "utf8")
    return "spilled"
}
```

Replace the block at `src/discover-repos.ts:236-245` with:

```typescript
await mkdir(join(rootDir, "data"), { recursive: true })
const outcome = await appendRows(join(rootDir, "data"), csvPath, newRows, logger)
logger.info(`${outcome === "written" ? "wrote" : "spilled"} ${newRows.length} new repos`)
```

- [ ] **Step 4: Run the full suite**

Run: `npx vitest run && npx tsc --noEmit`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/discover-repos.ts src/tests/discover-append.test.ts
git commit -m "fix(discover): append under the CSV lock, spilling instead of dropping rows"
```

---

### Task 4: Widen the schema and migrate the file

**Files:**
- Modify: `src/csv.ts` (`RepoRecord`, `CSV_COLUMNS`)
- Create: `src/migrate-csv-schema.ts`
- Modify: `package.json` (add `"migrate:csv": "tsx src/migrate-csv-schema.ts"`)
- Test: `src/tests/migrate-csv-schema.test.ts`

**Interfaces:**
- Produces:
  - New `RepoRecord` fields, appended in this order: `forks`, `pushed_at`, `archived`, `stats_checked_at`, `gone_at` (all `string`).
  - `migrateCsv(body: string): string` — pure; returns the body with `CSV_HEADER` and every row padded to `CSV_COLUMNS.length`.

- [ ] **Step 1: Write the failing test**

```typescript
it("rewrites the header and pads every row to the current width", () => {
    const oldHeader = "repo_author,repo_name,repo_url,stars,postid,description,domain,subdomain,repo_type,language,platforms,targets,is_resource_list"
    const body = `${oldHeader}\nre4,LibreCode,https://github.com/re4/LibreCode,80,123,"d",Code,Other,Application,C#,Linux,Generic,false\n`

    const out = migrateCsv(body)

    const lines = out.trim().split("\n")
    expect(lines[0]).toBe(CSV_HEADER)
    expect(parseCsvLine(lines[1])).toHaveLength(CSV_COLUMNS.length)
    expect(parseCsvLine(lines[1])[3]).toBe("80")          // stars preserved
    expect(parseCsvLine(lines[1]).at(-1)).toBe("")        // new columns empty
    expect(lines).toHaveLength(2)                          // row count preserved
})

it("is idempotent", () => {
    const once = migrateCsv(`${CSV_HEADER}\n`)
    expect(migrateCsv(once)).toBe(once)
})

it("preserves quoted fields containing commas", () => {
    const body = `${CSV_HEADER}\na,b,u,1,2,"x, y",D,S,T,L,P,G,false,,,,,\n`
    expect(parseCsvLine(migrateCsv(body).trim().split("\n")[1])[5]).toBe("x, y")
})
```

- [ ] **Step 2: Run and watch it fail**

Run: `npx vitest run src/tests/migrate-csv-schema.test.ts`
Expected: FAIL — cannot resolve `../migrate-csv-schema.ts`.

- [ ] **Step 3: Widen `csv.ts`**

Append to the `RepoRecord` interface and to `CSV_COLUMNS`, in this exact order after `is_resource_list`:

```typescript
    forks: string
    pushed_at: string          // UTC ISO-8601 from GitHub
    archived: string           // "true" | "false"
    stats_checked_at: string   // UTC ISO-8601, empty = never checked
    gone_at: string            // UTC ISO-8601, set only on a twice-confirmed 404
```

```typescript
export const CSV_COLUMNS: readonly (keyof RepoRecord)[] = [
    "repo_author", "repo_name", "repo_url", "stars", "postid", "description",
    "domain", "subdomain", "repo_type", "language", "platforms", "targets", "is_resource_list",
    "forks", "pushed_at", "archived", "stats_checked_at", "gone_at",
]
```

- [ ] **Step 4: Implement `migrate-csv-schema.ts`**

```typescript
// src/migrate-csv-schema.ts
import { readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CSV_COLUMNS, CSV_HEADER, parseCsvLine, recordToCsvLine, type RepoRecord } from "./csv.ts"
import { backupCsv, withCsvLock, writeCsvAtomic } from "./csv-store.ts"

export function migrateCsv(body: string): string {
    const lines = body.trim().split("\n")
    const out: string[] = [CSV_HEADER]
    for (const line of lines.slice(1)) {
        if (!line.trim()) continue
        const fields = parseCsvLine(line)
        const rec = {} as RepoRecord
        CSV_COLUMNS.forEach((c, i) => { rec[c] = fields[i] ?? "" })
        out.push(recordToCsvLine(rec))
    }
    return out.join("\n") + "\n"
}

async function main(): Promise<number> {
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
    const dataDir = join(rootDir, "data")
    const csvPath = join(dataDir, "github-repos.csv")
    const apply = process.argv.includes("--apply")
    const before = await readFile(csvPath, "utf8")
    const after = migrateCsv(before)
    const rowsBefore = before.trim().split("\n").length - 1
    const rowsAfter = after.trim().split("\n").length - 1
    console.log(JSON.stringify({ rowsBefore, rowsAfter, headerChanged: before.split("\n")[0] !== CSV_HEADER }))
    if (rowsBefore !== rowsAfter) { console.error("row count changed — refusing"); return 1 }
    if (!apply) { console.log("dry run; pass --apply to write"); return 0 }
    const done = await withCsvLock(dataDir, { waitMs: 5 * 60_000 }, async () => {
        await backupCsv(csvPath, 14)
        await writeCsvAtomic(csvPath, after)
        return true
    })
    if (!done) { console.error("could not acquire CSV lock"); return 1 }
    console.log("migrated")
    return 0
}

if (import.meta.url === `file://${process.argv[1]}`) {
    main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(1) })
}
```

- [ ] **Step 5: Run and watch them pass**

Run: `npx vitest run && npx tsc --noEmit`
Expected: all pass. Task 1 is what keeps the existing awesome tests green here.

- [ ] **Step 6: Commit**

```bash
git add src/csv.ts src/migrate-csv-schema.ts src/tests/migrate-csv-schema.test.ts package.json
git commit -m "feat(csv): widen schema with GitHub stat columns and add migration"
```

---

### Task 5: GitHub stats fetch with discriminated failures

**Files:**
- Create: `src/gh-stats.ts`
- Test: `src/tests/gh-stats.test.ts`

**Interfaces:**
- Produces:

```typescript
export interface RepoStats {
    fullName: string
    stars: number
    forks: number
    language: string | null
    pushedAt: string
    archived: boolean
}
export type StatsResult =
    | { kind: "ok"; stats: RepoStats; remaining: number }
    | { kind: "not-found"; remaining: number }
    | { kind: "rate-limited"; remaining: number }
    | { kind: "auth-failed" }
    | { kind: "transient"; status: number | null }
export async function fetchRepoStats(fullName: string, token: string | undefined, fetchImpl?: typeof fetch): Promise<StatsResult>
```

- [ ] **Step 1: Write the failing tests**

```typescript
const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers })

it("maps 200 to ok with the stats", async () => {
    const f = async () => res(200, { full_name: "a/b", stargazers_count: 80, forks_count: 4, language: "C#", pushed_at: "2026-08-01T00:00:00Z", archived: false }, { "x-ratelimit-remaining": "4999" })
    const r = await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)
    expect(r).toMatchObject({ kind: "ok", stats: { stars: 80, forks: 4, archived: false } })
})

it("distinguishes 404 from 403, 401 and 500", async () => {
    const at = async (s: number) => await fetchRepoStats("a/b", "t", (async () => res(s, {})) as unknown as typeof fetch)
    expect((await at(404)).kind).toBe("not-found")
    expect((await at(401)).kind).toBe("auth-failed")
    expect((await at(500)).kind).toBe("transient")
})

it("treats a 403 with no remaining quota as rate-limited, not as a dead repo", async () => {
    const f = async () => res(403, {}, { "x-ratelimit-remaining": "0" })
    // Collapsing this into not-found would stamp gone_at on live repos during a rate-limit event.
    expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("rate-limited")
})

it("maps a thrown network error to transient", async () => {
    const f = async () => { throw new Error("ECONNRESET") }
    expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("transient")
})
```

- [ ] **Step 2: Run and watch them fail**

Run: `npx vitest run src/tests/gh-stats.test.ts`
Expected: FAIL — cannot resolve `../gh-stats.ts`.

- [ ] **Step 3: Implement**

```typescript
// src/gh-stats.ts
export async function fetchRepoStats(fullName: string, token: string | undefined, fetchImpl: typeof fetch = fetch): Promise<StatsResult> {
    const headers: Record<string, string> = { Accept: "application/vnd.github.v3+json", "User-Agent": "x-scraper-stats/1.0" }
    if (token) headers.Authorization = `Bearer ${token}`
    let resp: Response
    try {
        resp = await fetchImpl(`https://api.github.com/repos/${fullName}`, { headers, signal: AbortSignal.timeout(15_000) })
    } catch {
        return { kind: "transient", status: null }
    }
    const remaining = parseInt(resp.headers.get("x-ratelimit-remaining") ?? "-1", 10)
    if (resp.status === 401) return { kind: "auth-failed" }
    if (resp.status === 403 || resp.status === 429) return { kind: "rate-limited", remaining }
    if (resp.status === 404) return { kind: "not-found", remaining }
    if (!resp.ok) return { kind: "transient", status: resp.status }
    const d = (await resp.json()) as Record<string, unknown>
    return {
        kind: "ok",
        remaining,
        stats: {
            fullName: String(d.full_name ?? fullName),
            stars: Number(d.stargazers_count ?? 0),
            forks: Number(d.forks_count ?? 0),
            language: (d.language as string | null) ?? null,
            pushedAt: String(d.pushed_at ?? ""),
            archived: Boolean(d.archived),
        },
    }
}
```

- [ ] **Step 4: Run and commit**

```bash
npx vitest run src/tests/gh-stats.test.ts && npx tsc --noEmit
git add src/gh-stats.ts src/tests/gh-stats.test.ts
git commit -m "feat(gh): fetch repo stats with discriminated failure results"
```

---

### Task 6: Pure selection and merge

**Files:**
- Create: `src/stats-merge.ts`
- Test: `src/tests/stats-merge.test.ts`

**Interfaces:**
- Consumes: `RepoStats`, `StatsResult` (Task 5); `RepoRecord`, `CSV_COLUMNS` (Task 4).
- Produces:

```typescript
export const GITHUB_OWNED = ["stars", "language", "forks", "pushed_at", "archived", "stats_checked_at", "gone_at"] as const
export type GithubPatch = Partial<Pick<RepoRecord, typeof GITHUB_OWNED[number]>>
export function selectSlice(rows: RepoRecord[], n: number): RepoRecord[]
export function patchFor(row: RepoRecord, result: StatsResult, nowIso: string): GithubPatch | null
export function mergePatches(rows: RepoRecord[], patches: Map<string, GithubPatch>): RepoRecord[]
export function assertWritable(rows: RepoRecord[]): void
```

- [ ] **Step 1: Write the failing tests**

```typescript
it("selects the least recently checked rows first, empty meaning never", () => {
    const rows = [r("a", "2026-08-02T00:00:00.000Z"), r("b", ""), r("c", "2026-07-01T00:00:00.000Z")]
    expect(selectSlice(rows, 2).map((x) => x.repo_url)).toEqual(["b", "c"])
})

it("never writes a GitHub description over the curated one", () => {
    const patch = patchFor(r("a", ""), { kind: "ok", remaining: 1, stats: s({ stars: 9 }) }, NOW)
    // The type forbids it; this asserts the value too.
    expect(Object.keys(patch!)).not.toContain("description")
    expect(patch!.stars).toBe("9")
})

it("does not stamp stats_checked_at on a transient failure, so the row retries first next run", () => {
    expect(patchFor(r("a", ""), { kind: "transient", status: 500 }, NOW)).toBeNull()
})

it("does not mark a repo gone on the first 404", () => {
    const p = patchFor(r("a", ""), { kind: "not-found", remaining: 1 }, NOW)
    expect(p?.gone_at).toBeUndefined()
})

it("marks a repo gone only when a 404 was already recorded", () => {
    const row = { ...r("a", ""), archived: "pending-404" }
    expect(patchFor(row, { kind: "not-found", remaining: 1 }, NOW)?.gone_at).toBe(NOW)
})

it("preserves row count and order, and keeps duplicate URLs", () => {
    const rows = [r("https://github.com/A/b", ""), r("https://github.com/x/y", ""), r("https://github.com/A/b", "")]
    const patches = new Map([["https://github.com/a/b", { stars: "5" }]])

    const out = mergePatches(rows, patches)

    // Keying a Map by repo_url and writing values() would silently delete a row here.
    expect(out).toHaveLength(3)
    expect(out.map((x) => x.repo_url)).toEqual(rows.map((x) => x.repo_url))
    expect(out[0].stars).toBe("5")
    expect(out[2].stars).toBe("5")
})

it("rejects any field containing a newline", () => {
    expect(() => assertWritable([{ ...r("a", ""), description: "one\ntwo" }])).toThrow(/newline/i)
})
```

- [ ] **Step 2: Run, watch fail, then implement**

Key points the implementation must honour:
- `selectSlice` sorts by `stats_checked_at` ascending with `""` first, tie-break `repo_url`, then `slice(0, n)`.
- `patchFor` returns `null` for `transient`, `rate-limited` and `auth-failed` — no timestamp, no write.
- For `ok`: set `stars`, `forks`, `pushed_at`, `archived`, `stats_checked_at`, and `language` **only when** `stats.language` is non-null (never clear a value).
- For `not-found`: first sighting records a pending marker, second sets `gone_at`.
- `mergePatches` lowercases both sides of the key, iterates `rows`, and returns a new array of the same length and order.
- `assertWritable` throws if any field matches `/[\r\n]/`.

- [ ] **Step 3: Run and commit**

```bash
npx vitest run src/tests/stats-merge.test.ts && npx tsc --noEmit
git add src/stats-merge.ts src/tests/stats-merge.test.ts
git commit -m "feat(stats): pure slice selection and GitHub-owned merge"
```

---

### Task 7: The refresh CLI

**Files:**
- Create: `src/refresh-stats.ts`
- Modify: `package.json` (`"refresh:stats": "tsx src/refresh-stats.ts"`)
- Test: `src/tests/refresh-stats.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 4, 5, 6.
- Produces: `runRefresh(deps): Promise<{ exitCode: number; summary: Record<string, number | string> }>` with `deps` supplying `rows`, `fetchStats`, `now`, and a `write` callback, so the whole run is testable without network or fs.

- [ ] **Step 1: Write the failing tests**

```typescript
it("writes nothing and exits non-zero when most fetches fail", async () => {
    const { exitCode, summary } = await runRefresh(deps({ results: Array(10).fill({ kind: "transient", status: 500 }) }))
    // A flapping uplink must never be able to rewrite the corpus.
    expect(exitCode).not.toBe(0)
    expect(summary.wrote).toBe(0)
})

it("stops the run when the rate limit is exhausted instead of sleeping", async () => {
    const { summary } = await runRefresh(deps({ results: [{ kind: "rate-limited", remaining: 0 }] }))
    expect(summary.stoppedReason).toBe("rate-limited")
})

it("aborts immediately on auth-failed", async () => {
    const { exitCode, summary } = await runRefresh(deps({ results: [{ kind: "auth-failed" }] }))
    expect(exitCode).not.toBe(0)
    expect(summary.wrote).toBe(0)
})

it("emits one JSON summary line", async () => {
    const { summary } = await runRefresh(deps({ results: [okResult(80)] }))
    expect(summary).toMatchObject({ checked: 1, errors: 0 })
})
```

- [ ] **Step 2: Implement**

Structure, in order: resolve slice size as `ceil(rows.length / 24)` (override `--limit`); loop **sequentially** with a ~150ms delay; abort the loop on `auth-failed` or `rate-limited`; collect patches; after the loop compute the 200-rate over attempted rows and, if `< 0.5` **or** the run aborted on auth, write nothing and return exit 1; otherwise take the lock (`waitMs: 10_000`, return 0 if not acquired), re-read, `mergePatches`, `assertWritable`, assert row count unchanged, `backupCsv`, `writeCsvAtomic`. Always print one JSON line. Support `--dry-run`.

- [ ] **Step 3: Run and commit**

```bash
npx vitest run && npx tsc --noEmit
git add src/refresh-stats.ts src/tests/refresh-stats.test.ts package.json
git commit -m "feat(stats): hourly staleness-ordered refresh CLI"
```

---

### Task 8: Surface the new data downstream

**Files:**
- Modify: `src/awesome/data.ts` (filter `gone_at`/`archived` in `buildDataset`)
- Modify: `index.html` (exclude gone rows; render "stats as of Xh ago")
- Test: `src/tests/awesome-data.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
it("excludes repos marked gone or archived from the published dataset", () => {
    const ds = buildDataset([
        rec({ repo_url: "https://github.com/a/b", stars: "50" }),
        rec({ repo_url: "https://github.com/c/d", stars: "50", gone_at: "2026-08-01T00:00:00.000Z" }),
        rec({ repo_url: "https://github.com/e/f", stars: "50", archived: "true" }),
    ])
    expect(ds.tools.map((t) => t.url)).toEqual(["https://github.com/a/b"])
})
```

- [ ] **Step 2: Implement, run, commit**

In `buildDataset`, skip rows where `gone_at` is non-empty or `archived === "true"`. In `index.html`, filter the same rows after parsing, and render the maximum `stats_checked_at` age as "stats as of Xh ago" so a dead refresher becomes visible publicly.

```bash
npx vitest run && npx tsc --noEmit
git add src/awesome/data.ts index.html src/tests/awesome-data.test.ts
git commit -m "feat(publish): hide gone/archived repos and show stats freshness"
```

---

### Task 9: Retire the unsafe one-shot script

`recheck-stars.ts --apply` rewrites all 7,451 rows regardless of `--limit`/`--offset`, holds no lock, and sleeps until rate-limit reset. It is superseded by Task 7.

**Files:**
- Delete: `src/recheck-stars.ts`, `src/tests/recheck-stars.test.ts`
- Modify: `package.json` (remove the `recheck` script)

- [ ] **Step 1: Delete, verify, commit**

```bash
git rm src/recheck-stars.ts src/tests/recheck-stars.test.ts
npx vitest run && npx tsc --noEmit
git add package.json
git commit -m "chore: remove recheck-stars, superseded by the locked refresh job"
```

---

### Task 10: systemd unit and deployment runbook

**Files:**
- Create: `deploy/systemd/x-monitor-refresh.service`, `deploy/systemd/x-monitor-refresh.timer`
- Create: `deploy/REFRESH.md`

- [ ] **Step 1: Write the units**

```ini
# x-monitor-refresh.service
[Unit]
Description=x-monitor: refresh GitHub stats for a slice of the corpus
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=%h/x-monitor
ExecStart=/usr/bin/npm run refresh:stats
TimeoutStartSec=25min
```

```ini
# x-monitor-refresh.timer
[Unit]
Description=x-monitor: hourly GitHub stats refresh

[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
```

`WorkingDirectory` is mandatory — `dotenv` resolves `.env` relative to the cwd. `Persistent=true` only works with `OnCalendar=`.

- [ ] **Step 2: Write `deploy/REFRESH.md`**

Document, in this order: (1) `npm run migrate:csv` dry run, inspect the JSON, then `--apply`; (2) `npm run refresh:stats -- --dry-run --limit 20` and eyeball the diff; (3) install the units, `systemctl --user daemon-reload`, `enable --now x-monitor-refresh.timer`; (4) health checks — `systemctl --user list-timers`, `journalctl --user -u x-monitor-refresh -n 50`, and the public "stats as of Xh ago" figure; (5) rollback — restore the newest `data/backups/github-repos-*.csv`, or fetch `gs://gh-ai.leap-forward.ca/data/github-repos.csv`.

- [ ] **Step 3: Commit**

```bash
git add deploy/
git commit -m "docs(deploy): systemd units and runbook for the stats refresher"
```

---

## Deployment (human-gated, not part of the workflow)

Do **not** deploy from the implementation workflow. After all tasks are green, deployment is a separate reviewed step: back up the box CSV, `scp` the files, run the migration dry run, inspect, apply, install the timer, watch one run.

## Self-review

**Spec coverage:** §1→T6/T7, §2→T5, §3→T5/T7, §4→T2/T3, §5→T2, §6→T6, §7→T1/T4, §8→T6, §9→T8, §10→T7/T8, §11→T10, §12→T9. All covered.

**Placeholders:** none — Tasks 6 and 7 describe implementations in prose but pin every behaviour with an executable test above it.

**Type consistency:** `RepoStats`/`StatsResult` (T5) are consumed by `patchFor` (T6) and `runRefresh` (T7); `GithubPatch` keys are a subset of `RepoRecord` fields added in T4; `withCsvLock`/`writeCsvAtomic`/`backupCsv` (T2) are used identically in T3, T4 and T7.
