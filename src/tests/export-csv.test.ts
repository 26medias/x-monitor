// src/tests/export-csv.test.ts
import { describe, it, expect } from "vitest"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { CSV_HEADER, parseCsvLine } from "../csv.ts"
import { openDb } from "../db.ts"
import { REPOS_SCHEMA } from "../schema-sql.ts"
import { importCsv } from "../migrate-to-sqlite.ts"
import { parseStars } from "../awesome/data.ts"
import { exportCsv } from "../export-csv.ts"

const NOW = "2026-08-02T12:00:00.000Z"

function tmp(): string {
    return mkdtempSync(join(tmpdir(), "export-csv-"))
}

/** A migrated, empty database. */
function freshDb(): DatabaseSync {
    const db = openDb(":memory:", { create: true })
    db.exec(REPOS_SCHEMA)
    return db
}

const row = (url: string, stars = "10") => `a,b,${url},${stars},1,"d",Code,Other,Library,TS,Linux,Generic,false`

/** A database holding `n` rows, inserted in URL order so id order is checkable. */
function seeded(n: number): DatabaseSync {
    const db = freshDb()
    const lines = [CSV_HEADER, ...Array.from({ length: n }, (_, i) => row(`https://github.com/a/${i}`))]
    importCsv(db, `${lines.join("\n")}\n`, NOW)
    return db
}

describe("exportCsv: publication filter", () => {
    it("omits confirmed-dead repos from the published CSV", async () => {
        // This CSV feeds the markdown catalog and the public site; a gone repo is a 404 or
        // a takedown page for every reader. The SQLite artifact deliberately keeps them.
        const db = seeded(10)
        db.exec("UPDATE repos SET gone_at = '2026-08-01T00:00:00.000Z' WHERE id IN (2, 5, 9)")
        const out = join(tmp(), "out.csv")
        expect(await exportCsv(db, out)).toBe(7)
        const urls = readFileSync(out, "utf8").trim().split("\n").slice(1).map((l) => parseCsvLine(l)[2])
        expect(urls).not.toContain("https://github.com/a/1")
        expect(urls).not.toContain("https://github.com/a/4")
        expect(urls).toHaveLength(7)
    })

    it("keeps a repo that is merely missing, not yet confirmed gone", async () => {
        // missing_since alone is an unfinished 24h confirmation, not a death.
        const db = seeded(4)
        db.exec("UPDATE repos SET missing_since = '2026-08-01T00:00:00.000Z' WHERE id = 2")
        expect(await exportCsv(db, join(tmp(), "out.csv"))).toBe(4)
    })
})

describe("exportCsv", () => {
    it("writes every row in id order with the exact public header", async () => {
        const out = join(tmp(), "out.csv")
        expect(await exportCsv(seeded(3), out)).toBe(3)
        const lines = readFileSync(out, "utf8").trim().split("\n")
        expect(lines[0]).toBe(CSV_HEADER)
        expect(lines).toHaveLength(4)
        expect(lines.slice(1).map((l) => parseCsvLine(l)[2])).toEqual([
            "https://github.com/a/0",
            "https://github.com/a/1",
            "https://github.com/a/2",
        ])
    })

    it("renders NULL as an empty field, never the string null", async () => {
        const db = seeded(1)
        db.prepare("UPDATE repos SET stars = NULL").run()
        const out = join(tmp(), "out.csv")
        await exportCsv(db, out)
        expect(parseCsvLine(readFileSync(out, "utf8").trim().split("\n")[1])[3]).toBe("")
    })

    it("refuses to write an empty export", async () => {
        const out = join(tmp(), "out.csv")
        writeFileSync(out, `${CSV_HEADER}\nexisting\n`)
        // deploy.sh uploads unconditionally, so a valid-but-empty file would destroy the
        // only off-box copy with nothing having "failed".
        await expect(exportCsv(freshDb(), out)).rejects.toThrow(/empty|0 rows/i)
        expect(readFileSync(out, "utf8")).toContain("existing")
    })

    it("refuses when the row count collapses versus the file being replaced", async () => {
        const out = join(tmp(), "out.csv")
        writeFileSync(out, `${CSV_HEADER}\n${Array.from({ length: 100 }, (_, i) => `r${i}`).join("\n")}\n`)
        await expect(exportCsv(seeded(50), out)).rejects.toThrow(/shrink|ratio/i)
        expect(readFileSync(out, "utf8")).toContain("r99")
    })

    it("allows a shrink that stays within the ratio", async () => {
        const out = join(tmp(), "out.csv")
        writeFileSync(out, `${CSV_HEADER}\n${Array.from({ length: 100 }, (_, i) => `r${i}`).join("\n")}\n`)
        // 98 of 100 is exactly the default 0.98 floor: an export that loses two rows to a
        // deletion must still be publishable without a flag.
        expect(await exportCsv(seeded(98), out)).toBe(98)
    })

    it("honours an explicit minRatio", async () => {
        const out = join(tmp(), "out.csv")
        writeFileSync(out, `${CSV_HEADER}\n${Array.from({ length: 100 }, (_, i) => `r${i}`).join("\n")}\n`)
        expect(await exportCsv(seeded(50), out, { minRatio: 0.5 })).toBe(50)
    })

    it("exports only the 13 public columns, not the phase-2 ones", async () => {
        const out = join(tmp(), "out.csv")
        await exportCsv(seeded(1), out)
        expect(parseCsvLine(readFileSync(out, "utf8").trim().split("\n")[0])).toHaveLength(13)
        expect(parseCsvLine(readFileSync(out, "utf8").trim().split("\n")[1])).toHaveLength(13)
    })

    it("quotes a description containing commas and quotes so it round-trips", async () => {
        const db = freshDb()
        importCsv(db, `${CSV_HEADER}\na,b,https://github.com/a/b,10,1,"x, ""y"" z",Code,Other,Library,TS,Linux,Generic,false\n`, NOW)
        const out = join(tmp(), "out.csv")
        await exportCsv(db, out)
        expect(parseCsvLine(readFileSync(out, "utf8").trim().split("\n")[1])[5]).toBe('x, "y" z')
    })
})

describe("public contracts", () => {
    it("keeps the public CSV header byte-for-byte", () => {
        // index.html maps by column NAME; renaming one silently breaks the site, and the
        // header is now generated, so this test is the only remaining witness.
        expect(CSV_HEADER).toBe(
            "repo_author,repo_name,repo_url,stars,postid,description,domain,subdomain,repo_type,language,platforms,targets,is_resource_list",
        )
    })

    it("still treats an empty stars field as 0 downstream", () => {
        // Why NULL stars need no downstream change: parseStars("") already yields 0 and
        // MIN_STARS = 10 already excludes those rows.
        expect(parseStars("")).toBe(0)
    })
})
