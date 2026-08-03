// src/tests/backup-db.test.ts
import { describe, it, expect } from "vitest"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { CSV_HEADER } from "../csv.ts"
import { openDb } from "../db.ts"
import { REPOS_SCHEMA } from "../schema-sql.ts"
import { importCsv } from "../migrate-to-sqlite.ts"
import { backupDb, dailyBackup } from "../backup-db.ts"

const NOW = "2026-08-02T12:00:00.000Z"

function tmp(): string {
    return mkdtempSync(join(tmpdir(), "backup-db-"))
}

const row = (url: string) => `a,b,${url},10,1,"d",Code,Other,Library,TS,Linux,Generic,false`

/** A migrated database holding `n` rows. */
function seeded(n: number): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    const lines = [CSV_HEADER, ...Array.from({ length: n }, (_, i) => row(`https://github.com/a/${i}`))]
    importCsv(db, `${lines.join("\n")}\n`, NOW)
    return db
}

describe("backupDb", () => {
    it("writes one snapshot per day and skips the second call", () => {
        const db = seeded(2)
        const dir = tmp()
        expect(backupDb(db, dir, "2026-08-02", 14)).toContain("repos-2026-08-02.sqlite")
        // Called before every write, an unconditional backup overwrites a good snapshot
        // with a corrupted one within minutes — the bug this replaces.
        expect(backupDb(db, dir, "2026-08-02", 14)).toBeNull()
        expect(readdirSync(dir)).toEqual(["repos-2026-08-02.sqlite"])
    })

    it("keeps only the newest N snapshots", () => {
        const db = seeded(1)
        const dir = tmp()
        for (const d of ["2026-07-30", "2026-07-31", "2026-08-01", "2026-08-02"]) backupDb(db, dir, d, 2)
        expect(readdirSync(dir).sort()).toEqual(["repos-2026-08-01.sqlite", "repos-2026-08-02.sqlite"])
    })

    it("produces a readable database, not a torn file copy", () => {
        // A WAL database is three files; copying the main one yields a stale or corrupt
        // copy. VACUUM INTO is the only safe snapshot.
        const p = backupDb(seeded(3), tmp(), "2026-08-02", 14)!
        expect(openDb(p).prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 3 })
    })

    it("creates the backup directory on the first run", () => {
        const dir = join(tmp(), "backups")
        const p = backupDb(seeded(1), dir, "2026-08-02", 14)
        expect(p).not.toBeNull()
        expect(existsSync(p!)).toBe(true)
    })

    it("prunes only its own snapshots", () => {
        // The directory is on the box, not sacred — but deleting whatever else happens to
        // sit beside the snapshots is not this function's job.
        const dir = tmp()
        writeFileSync(join(dir, "NOTES.md"), "keep me\n")
        for (const d of ["2026-08-01", "2026-08-02"]) backupDb(seeded(1), dir, d, 1)
        expect(readdirSync(dir).sort()).toEqual(["NOTES.md", "repos-2026-08-02.sqlite"])
    })

    it("refuses a keep count below 1 instead of deleting the snapshot it just wrote", () => {
        expect(() => backupDb(seeded(1), tmp(), "2026-08-02", 0)).toThrow(/keep/i)
    })

    it("claims no name when the snapshot cannot be written", () => {
        // A half-written file under today's name would make every later call that day
        // return null and skip — silently pinning the box to a corrupt snapshot.
        const db = seeded(1)
        db.close()
        const dir = tmp()
        expect(() => backupDb(db, dir, "2026-08-02", 14)).toThrow()
        expect(readdirSync(dir)).toEqual([])
    })
})

describe("dailyBackup", () => {
    it("snapshots once per day and skips the rest of that day's calls", () => {
        const dir = mkdtempSync(join(tmpdir(), "daily-"))
        const db = seeded(2)
        const warns: string[] = []
        const log = { warn: (m: string) => warns.push(m) }

        const first = dailyBackup(db, dir, "2026-08-03T04:54:08.676Z", 14, log)
        const second = dailyBackup(db, dir, "2026-08-03T05:10:55.048Z", 14, log)

        expect(first).toContain("repos-2026-08-03.sqlite")
        expect(second).toBeNull()
        expect(warns).toEqual([])
        rmSync(dir, { recursive: true, force: true })
    })

    it("never lets a backup failure break the caller's write path", () => {
        const dir = mkdtempSync(join(tmpdir(), "daily-"))
        const blocked = join(dir, "backups")
        writeFileSync(blocked, "not a directory")   // mkdirSync will throw on this
        const warns: string[] = []

        // Discovery must keep working even if snapshots cannot be written.
        expect(() => dailyBackup(seeded(1), blocked, "2026-08-03", 14, { warn: (m) => warns.push(m) })).not.toThrow()
        expect(warns.join(" ")).toMatch(/backup/i)
        rmSync(dir, { recursive: true, force: true })
    })
})
