// src/tests/export-sqlite.test.ts
import { describe, it, expect } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { CSV_HEADER } from "../csv.ts"
import { openDb } from "../db.ts"
import { REPOS_SCHEMA } from "../schema-sql.ts"
import { importCsv } from "../migrate-to-sqlite.ts"
import { exportSqlite } from "../export-sqlite.ts"

const NOW = "2026-08-02T12:00:00.000Z"

function tmp(): string {
    return mkdtempSync(join(tmpdir(), "export-sqlite-"))
}

const row = (url: string) => `a,b,${url},10,1,"d",Code,Other,Library,TS,Linux,Generic,false`

function seeded(n: number): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    const lines = [CSV_HEADER, ...Array.from({ length: n }, (_, i) => row(`https://github.com/a/${i}`))]
    importCsv(db, `${lines.join("\n")}\n`, NOW)
    return db
}

/** Repo count read back through `openDb`, which also asserts the schema version. */
function countIn(path: string): number {
    const db = openDb(path)
    try {
        return Number((db.prepare("SELECT count(*) c FROM repos").get() as { c: number }).c)
    } finally {
        db.close()
    }
}

describe("exportSqlite", () => {
    it("writes a snapshot that openDb accepts and that holds every row", async () => {
        const out = join(tmp(), "repos.sqlite")
        expect(await exportSqlite(seeded(5), out)).toBe(5)
        expect(countIn(out)).toBe(5)
    })

    it("writes one self-contained file, with no WAL sidecars to carry alongside", async () => {
        // The published artifact is a single committed file. A snapshot that still needed
        // its -wal to be complete would be silently truncated for everyone downloading it.
        const dir = tmp()
        await exportSqlite(seeded(3), join(dir, "repos.sqlite"))
        expect(readdirSync(dir)).toEqual(["repos.sqlite"])
    })

    it("overwrites an existing snapshot in place", async () => {
        // VACUUM INTO refuses to write a file that already exists, so a naive
        // implementation works exactly once and then fails every publish after it.
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        await exportSqlite(seeded(3), out)
        expect(await exportSqlite(seeded(9), out)).toBe(9)
        // Reading the previous snapshot must leave nothing beside the artifact.
        expect(readdirSync(dir)).toEqual(["repos.sqlite"])
        expect(countIn(out)).toBe(9)
    })

    it("creates the target directory when the catalog has no data dir yet", async () => {
        const out = join(tmp(), "data", "repos.sqlite")
        await exportSqlite(seeded(2), out)
        expect(existsSync(out)).toBe(true)
    })

    it("refuses to publish an empty store", async () => {
        const out = join(tmp(), "repos.sqlite")
        await expect(exportSqlite(seeded(0), out)).rejects.toThrow(/empty/)
        expect(existsSync(out)).toBe(false)
    })

    it("refuses to replace a good snapshot with a collapsed one", async () => {
        const out = join(tmp(), "repos.sqlite")
        await exportSqlite(seeded(100), out)
        await expect(exportSqlite(seeded(50), out)).rejects.toThrow(/shrink/)
        // The point of the guard: the previous artifact survives intact.
        expect(countIn(out)).toBe(100)
    })

    it("leaves no scratch file behind when the export fails after vacuuming", async () => {
        // The guard-rejection case cannot exercise this: it throws before the scratch is
        // ever created, so asserting on it is vacuously true. Failing the *rename* is what
        // actually reaches the cleanup path — here the target is a directory, so the
        // vacuum succeeds and the rename onto it does not.
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        mkdirSync(out)
        await expect(exportSqlite(seeded(3), out)).rejects.toThrow()
        expect(readdirSync(dir)).toEqual(["repos.sqlite"])
    })

    /** Plants a scratch file and backdates it well past the concurrency window. */
    function plantStaleScratch(out: string, name = "99999"): void {
        const path = `${out}.${name}.tmp`
        writeFileSync(path, "half a database")
        const hourAgo = new Date(Date.now() - 3600_000)
        utimesSync(path, hourAgo, hourAgo)
    }

    it("sweeps a scratch file stranded by an earlier killed export", async () => {
        // The catalog repo is staged with `git add -A`, so a scratch left by a SIGKILL
        // mid-vacuum would be committed and pushed as a multi-MB half-written database,
        // and would keep the tree dirty on every run afterwards.
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        plantStaleScratch(out)
        await exportSqlite(seeded(3), out)
        expect(readdirSync(dir)).toEqual(["repos.sqlite"])
    })

    it("sweeps before the guards, so a refused export still leaves the tree clean", async () => {
        // The run most likely to strand a scratch is also the one most likely to be
        // refused. Cleanup contingent on success means the stray gets committed daily.
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        await exportSqlite(seeded(100), out)
        plantStaleScratch(out)
        await expect(exportSqlite(seeded(1), out)).rejects.toThrow(/shrink/)
        expect(readdirSync(dir)).toEqual(["repos.sqlite"])
    })

    it("spares a scratch whose owning process is still alive", async () => {
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        writeFileSync(`${out}.${process.pid}.abcd.tmp`, "a concurrent export's live scratch")
        await exportSqlite(seeded(3), out)
        expect(readdirSync(dir).sort()).toEqual([`repos.sqlite`, `repos.sqlite.${process.pid}.abcd.tmp`])
    })

    it("sweeps a seconds-old orphan whose owner is gone", async () => {
        // The case an age window gets backwards, and the likeliest one in practice: an
        // operator re-running a deploy that just crashed. Young-means-live would preserve
        // the orphan, and `git add -A` would commit and push a half-written database.
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        writeFileSync(`${out}.4194305.abcd.tmp`, "orphan from a killed export, seconds old")
        await exportSqlite(seeded(3), out)
        expect(readdirSync(dir)).toEqual(["repos.sqlite"])
    })

    it("publishes even when a stale scratch is somehow a directory", async () => {
        // rm's `force` suppresses ENOENT, not EISDIR. Under `set -euo pipefail` an
        // unhandled throw here aborts every deploy until someone logs into the box.
        const dir = tmp()
        const out = join(dir, "repos.sqlite")
        const stray = `${out}.99999.tmp`
        mkdirSync(stray)
        const hourAgo = new Date(Date.now() - 3600_000)
        utimesSync(stray, hourAgo, hourAgo)
        expect(await exportSqlite(seeded(3), out)).toBe(3)
        expect(existsSync(out)).toBe(true)
    })

    it("exports a live on-disk WAL store, where a file copy would lose the data", async () => {
        // Every other test here sources from :memory:, which has no WAL and therefore
        // cannot tell VACUUM INTO apart from copyFile. This is the case the module exists
        // for: with the rows still in the -wal, copying the main file alone yields an
        // unreadable or stale database that nothing downstream would flag.
        const srcDir = tmp()
        const src = join(srcDir, "store.sqlite")
        const db = openDb(src, { create: true })
        try {
            db.exec(REPOS_SCHEMA)
            const lines = [CSV_HEADER, ...Array.from({ length: 200 }, (_, i) => row(`https://github.com/a/${i}`))]
            importCsv(db, `${lines.join("\n")}\n`, NOW)
            expect(existsSync(`${src}-wal`)).toBe(true)

            const outDir = tmp()
            const out = join(outDir, "repos.sqlite")
            expect(await exportSqlite(db, out)).toBe(200)
            // Asserted before countIn opens it: the artifact must be complete on its own,
            // carrying no -wal of its own even though its source has one.
            expect(readdirSync(outDir)).toEqual(["repos.sqlite"])
            expect(countIn(out)).toBe(200)
        } finally {
            db.close()
        }
    })

    it("refuses a mass false-gone even though the row count is unchanged", async () => {
        // The artifacts describe different populations: this one ships every row, the CSV
        // ships only the live ones. Guarding the total alone made this export ACCEPT
        // exactly what export-csv refuses, and the publish survived that contradiction
        // only because deploy.sh happens to run the CSV first under `set -e`.
        const out = join(tmp(), "repos.sqlite")
        const db = seeded(100)
        await exportSqlite(db, out)
        db.exec("UPDATE repos SET gone_at = '2026-08-01T00:00:00.000Z' WHERE id <= 40")
        await expect(exportSqlite(db, out)).rejects.toThrow(/publishable/)
        // The previous good artifact survives intact.
        expect(countIn(out)).toBe(100)
    })

    it("still allows an ordinary trickle of deaths through", async () => {
        // A guard that blocks the normal case is worse than no guard.
        const out = join(tmp(), "repos.sqlite")
        const db = seeded(100)
        await exportSqlite(db, out)
        db.exec("UPDATE repos SET gone_at = '2026-08-01T00:00:00.000Z' WHERE id <= 1")
        expect(await exportSqlite(db, out)).toBe(100)
    })

    it("keeps the shrink guard armed against a snapshot from an older schema version", async () => {
        // The guard must survive a schema bump. Reading the baseline through openDb would
        // throw on the version assertion, be swallowed as "no previous snapshot", and let
        // the first publish after a migration overwrite a good artifact with a collapsed
        // one — the one run where that is most likely to happen.
        const out = join(tmp(), "repos.sqlite")
        await exportSqlite(seeded(100), out)
        const stale = new DatabaseSync(out)
        stale.exec("PRAGMA user_version = 1")
        stale.close()
        await expect(exportSqlite(seeded(50), out)).rejects.toThrow(/shrink/)
    })

    it("treats an unreadable previous snapshot as no baseline rather than failing", async () => {
        // A half-written or foreign file at the target must not wedge every future publish.
        const out = join(tmp(), "repos.sqlite")
        writeFileSync(out, "not a database")
        expect(await exportSqlite(seeded(4), out)).toBe(4)
        expect(countIn(out)).toBe(4)
    })
})
