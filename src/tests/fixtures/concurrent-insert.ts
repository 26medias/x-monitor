// src/tests/fixtures/concurrent-insert.ts
//
//     tsx concurrent-insert.ts <dbPath> <tag> <count>
//
// Inserts <count> rows tagged with <tag> inside ONE transaction, holding the write lock
// for ~300ms first. Two of these run at once in `repos-repo.test.ts`, so one provably
// finds the lock held and must wait it out on `busy_timeout`.
//
// It exits non-zero on ANY error. A swallowed SQLITE_BUSY here would look exactly like
// success while silently dropping 25 discovered repos, and this is the only test that
// exercises a real second connection — `busy_timeout` is per-connection and defaults to
// 0, so nothing else would notice if `openDb` stopped setting it.
import type { RepoRecord } from "../../csv.ts"
import { openDb, tx } from "../../db.ts"
import { insertReposWithinTx } from "../../repos-repo.ts"

/** Long enough that the other process cannot possibly finish before this one starts. */
const HOLD_MS = 300

const [dbPath, tag, countRaw] = process.argv.slice(2)
if (!dbPath || !tag || !countRaw) {
    throw new Error("usage: concurrent-insert.ts <dbPath> <tag> <count>")
}

const count = Number(countRaw)
if (!Number.isInteger(count) || count <= 0) throw new Error(`bad count ${JSON.stringify(countRaw)}`)

const nowIso = new Date().toISOString()
const records: RepoRecord[] = Array.from({ length: count }, (_, i) => ({
    repo_author: tag,
    repo_name: `r${i}`,
    repo_url: `https://github.com/${tag}/r${i}`,
    stars: String(i),
    postid: "1",
    description: "d",
    domain: "Code",
    subdomain: "Other",
    repo_type: "Library",
    language: "TS",
    platforms: "Linux",
    targets: "Generic",
    is_resource_list: "false",
}))

const db = openDb(dbPath)
try {
    const inserted = tx(db, () => {
        // Inside the transaction on purpose: BEGIN IMMEDIATE has already taken the write
        // lock, so this is the window the other process has to wait out.
        const until = Date.now() + HOLD_MS
        while (Date.now() < until) { /* hold the lock */ }
        return insertReposWithinTx(db, records, nowIso)
    })
    if (inserted !== count) throw new Error(`${tag}: inserted ${inserted} of ${count} rows`)
} finally {
    db.close()
}
