// src/tests/repos-repo.test.ts
import { describe, it, expect } from "vitest"
import { spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import type { RepoRecord } from "../csv.ts"
import { openDb } from "../db.ts"
import { REPOS_SCHEMA } from "../schema-sql.ts"
import { insertRepos, loadExistingUrls } from "../repos-repo.ts"

const NOW = "2026-08-02T12:00:00.000Z"

function tmp(): string {
    return mkdtempSync(join(tmpdir(), "repos-repo-"))
}

/** A migrated, empty in-memory database. */
function freshDb(): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    return db
}

/** A migrated, empty database on disk — needed wherever WAL and locking matter. */
function freshDbAt(path: string): void {
    const db = openDb(path, { create: true })
    db.exec(REPOS_SCHEMA)
    db.close()
}

function rec(url: string): RepoRecord {
    const [repo_author, repo_name] = url.split("/").slice(-2)
    return {
        repo_author,
        repo_name,
        repo_url: url,
        stars: "10",
        postid: "1",
        description: "d",
        domain: "Code",
        subdomain: "Other",
        repo_type: "Library",
        language: "TS",
        platforms: "Linux",
        targets: "Generic",
        is_resource_list: "false",
    }
}

describe("loadExistingUrls", () => {
    it("returns an empty set for an empty store", () => {
        expect(loadExistingUrls(freshDb()).size).toBe(0)
    })

    it("lowercases every stored URL so the caller's comparison is case-insensitive", () => {
        const db = freshDb()
        insertRepos(db, [rec("https://github.com/Owner/Repo"), rec("https://github.com/c/d")], NOW)
        expect(loadExistingUrls(db)).toEqual(new Set(["https://github.com/owner/repo", "https://github.com/c/d"]))
    })
})

describe("insertRepos", () => {
    it("returns the number of rows actually inserted", () => {
        const db = freshDb()
        // DatabaseSync has no .changes property (it is undefined) — sum stmt.run().changes.
        expect(
            insertRepos(
                db,
                [rec("https://github.com/a/b"), rec("https://github.com/A/B"), rec("https://github.com/c/d")],
                NOW,
            ),
        ).toBe(2)
    })

    it("skips a repo already tracked under different casing", () => {
        const db = freshDb()
        insertRepos(db, [rec("https://github.com/A/b")], NOW)
        expect(insertRepos(db, [rec("https://github.com/a/B")], NOW)).toBe(0)
        expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 1 })
    })

    it("inserts nothing if any row in the batch is invalid", () => {
        const db = freshDb()
        expect(() =>
            insertRepos(db, [rec("https://github.com/a/b"), { ...rec("https://github.com/c/d"), stars: "abc" }], NOW),
        ).toThrow()
        expect(db.prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 0 })
    })

    it("stores an empty stars field as NULL and stamps created_at", () => {
        // Binding "" into the INTEGER column throws, so the conversion is mandatory here
        // too — a repo the GitHub API answered without a star count must not abort a run.
        const db = freshDb()
        insertRepos(db, [{ ...rec("https://github.com/a/b"), stars: "" }], NOW)
        expect(db.prepare("SELECT stars, created_at FROM repos").get()).toMatchObject({ stars: null, created_at: NOW })
    })

    it("leaves the phase-2 columns NULL", () => {
        const db = freshDb()
        insertRepos(db, [rec("https://github.com/a/b")], NOW)
        expect(db.prepare("SELECT forks, pushed_at, gone_at FROM repos").get()).toMatchObject({
            forks: null,
            pushed_at: null,
            gone_at: null,
        })
    })

    it("lets a second process wait out a held write lock instead of failing", async () => {
        const f = join(tmp(), "c.sqlite")
        freshDbAt(f)
        const fixture = fileURLToPath(new URL("./fixtures/concurrent-insert.ts", import.meta.url))
        const tsxBin = fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url))
        const run = (tag: string) =>
            new Promise<void>((res, rej) => {
                const p = spawn(tsxBin, [fixture, f, tag, "25"], { stdio: "inherit" })
                p.on("exit", (c) => (c === 0 ? res() : rej(new Error(`${tag} exited ${c}`))))
            })
        await Promise.all([run("a"), run("b")])
        expect(openDb(f).prepare("SELECT count(*) c FROM repos").get()).toMatchObject({ c: 50 })
    }, 60000)
})
