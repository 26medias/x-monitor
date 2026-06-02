// src/tests/awesome-data.test.ts
import { describe, it, expect } from "vitest"
import { writeFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { parseStars, toAwesomeRepo, buildDataset, loadRepoRecords, MIN_STARS } from "../awesome/data.ts"
import { CSV_HEADER, recordToCsvLine, type RepoRecord } from "../csv.ts"

const rec = (over: Partial<RepoRecord> = {}): RepoRecord => ({
    repo_author: "acme",
    repo_name: "thing",
    repo_url: "https://github.com/acme/thing",
    stars: "42",
    postid: "1",
    description: "A thing",
    domain: "Code",
    subdomain: "Generation",
    repo_type: "Library",
    language: "Python",
    platforms: "CLI;Linux",
    targets: "Claude Code;Cursor",
    is_resource_list: "false",
    ...over,
})

describe("parseStars", () => {
    it("parses digits, strips separators, defaults to 0", () => {
        expect(parseStars("1,234")).toBe(1234)
        expect(parseStars("42")).toBe(42)
        expect(parseStars("")).toBe(0)
        expect(parseStars("abc")).toBe(0)
    })
})

describe("toAwesomeRepo", () => {
    it("maps fields and splits targets, language stays as-is", () => {
        const r = toAwesomeRepo(rec({ targets: "Claude Code;Cursor", language: "Python" }))
        expect(r.name).toBe("thing")
        expect(r.stars).toBe(42)
        expect(r.targets).toEqual(["Claude Code", "Cursor"])
        expect(r.language).toBe("Python")
    })
    it("empty targets -> [] and empty language -> ''", () => {
        const r = toAwesomeRepo(rec({ targets: "", language: "" }))
        expect(r.targets).toEqual([])
        expect(r.language).toBe("")
    })
})

describe("buildDataset", () => {
    it("filters below MIN_STARS and partitions resource lists", () => {
        const ds = buildDataset([
            rec({ repo_name: "keep", stars: "10", is_resource_list: "false" }),
            rec({ repo_name: "drop", stars: "9", is_resource_list: "false" }),
            rec({ repo_name: "list", stars: "500", is_resource_list: "true" }),
        ])
        expect(MIN_STARS).toBe(10)
        expect(ds.tools.map(r => r.name)).toEqual(["keep"])
        expect(ds.resourceLists.map(r => r.name)).toEqual(["list"])
    })
})

describe("loadRepoRecords", () => {
    it("parses a CSV file into records and skips header", async () => {
        const dir = await mkdir(join(tmpdir(), `awesome-load-${process.pid}-${MIN_STARS}`), { recursive: true })
        const path = join(dir!, "repos.csv")
        const rows = [
            CSV_HEADER,
            recordToCsvLine(rec({ repo_name: "alpha", description: "has, comma" })),
            recordToCsvLine(rec({ repo_name: "beta" })),
        ]
        await writeFile(path, rows.join("\n"), "utf8")
        const records = await loadRepoRecords(path)
        expect(records.map(r => r.repo_name)).toEqual(["alpha", "beta"])
        expect(records[0].description).toBe("has, comma")
        await rm(dir!, { recursive: true, force: true })
    })

    it("skips malformed rows with too few columns", async () => {
        const dir = await mkdir(join(tmpdir(), `awesome-load-short-${process.pid}`), { recursive: true })
        const path = join(dir!, "repos.csv")
        await writeFile(path, [CSV_HEADER, "only,three,columns"].join("\n"), "utf8")
        expect(await loadRepoRecords(path)).toEqual([])
        await rm(dir!, { recursive: true, force: true })
    })
})
