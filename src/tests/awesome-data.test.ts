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

import { compareRepos, sorted, type AwesomeRepo } from "../awesome/data.ts"

const repo = (over: Partial<AwesomeRepo>): AwesomeRepo => ({
    author: "a", name: "n", url: "https://github.com/a/n", stars: 0,
    description: "", domain: "Code", subdomain: "Generation", type: "Library",
    language: "Python", targets: [], ...over,
})

describe("compareRepos / sorted", () => {
    it("orders by stars desc, then name case-insensitive, then url", () => {
        const a = repo({ name: "Zeta", stars: 100, url: "https://github.com/x/1" })
        const b = repo({ name: "alpha", stars: 100, url: "https://github.com/x/2" })
        const c = repo({ name: "beta", stars: 50, url: "https://github.com/x/3" })
        const out = sorted([c, a, b])
        expect(out.map(r => r.name)).toEqual(["alpha", "Zeta", "beta"])
    })
    it("breaks exact name ties by url", () => {
        const a = repo({ name: "same", stars: 10, url: "https://github.com/a/z" })
        const b = repo({ name: "same", stars: 10, url: "https://github.com/a/a" })
        expect(sorted([a, b]).map(r => r.url)).toEqual([
            "https://github.com/a/a", "https://github.com/a/z",
        ])
    })
    it("sorted does not mutate its input", () => {
        const input = [repo({ stars: 1 }), repo({ stars: 9 })]
        const copy = [...input]
        sorted(input)
        expect(input).toEqual(copy)
    })
})

import {
    byDomain, byType, byLanguage, byTarget, topStarred, resourceListsByDomain,
} from "../awesome/data.ts"

describe("byDomain", () => {
    it("groups by domain then subdomain in schema order, Other last", () => {
        const tools = [
            repo({ domain: "Code", subdomain: "Other", stars: 5_000 }),
            repo({ domain: "Code", subdomain: "Generation", stars: 10 }),
            repo({ domain: "Code", subdomain: "Review", stars: 20 }),
        ]
        const groups = byDomain(tools)
        const code = groups.find(g => g.domain === "Code")!
        expect(code.total).toBe(3)
        // Generation precedes Review precedes Other (schema order), even though Other has more stars
        expect(code.subgroups.map(s => s.subdomain)).toEqual(["Generation", "Review", "Other"])
    })
    it("omits domains with no repos", () => {
        const groups = byDomain([repo({ domain: "Code", subdomain: "Generation" })])
        expect(groups.every(g => g.total > 0)).toBe(true)
        expect(groups.find(g => g.domain === "Gaming")).toBeUndefined()
    })
})

describe("byType", () => {
    it("orders types by schema declaration order", () => {
        const groups = byType([
            repo({ type: "Library" }),
            repo({ type: "Application" }),
        ])
        // schema.ts lists Application before Library
        expect(groups.map(g => g.name)).toEqual(["Application", "Library"])
    })
})

describe("byLanguage", () => {
    it("orders by count desc, empty language becomes Unknown placed last", () => {
        const groups = byLanguage([
            repo({ language: "Python" }), repo({ language: "Python" }),
            repo({ language: "Rust" }),
            repo({ language: "" }),
        ])
        expect(groups.map(g => g.name)).toEqual(["Python", "Rust", "Unknown"])
    })
})

describe("byTarget", () => {
    it("fans a multi-target repo into each target, drops untargeted repos", () => {
        const groups = byTarget([
            repo({ name: "multi", targets: ["Claude Code", "Cursor"] }),
            repo({ name: "none", targets: [] }),
        ])
        const names = groups.map(g => g.name).sort()
        expect(names).toEqual(["Claude Code", "Cursor"])
        expect(groups.flatMap(g => g.repos.map(r => r.name))).not.toContain("none")
    })
})

describe("topStarred", () => {
    it("returns the n highest by total order", () => {
        const tools = [repo({ stars: 1 }), repo({ stars: 9 }), repo({ stars: 5 })]
        expect(topStarred(tools, 2).map(r => r.stars)).toEqual([9, 5])
    })
})

describe("resourceListsByDomain", () => {
    it("groups by domain in schema order", () => {
        const groups = resourceListsByDomain([
            repo({ domain: "Code" }), repo({ domain: "Text" }),
        ])
        // DOMAINS lists Text (index 3) before Code (index 4): schema order wins over input order
        expect(groups.map(g => g.name)).toEqual(["Text", "Code"])
    })
})
