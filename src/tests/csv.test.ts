// src/tests/csv.test.ts
import { describe, it, expect } from "vitest"
import { writeFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import {
    CSV_COLUMNS,
    CSV_HEADER,
    recordToCsvLine,
    parseCsvLine,
    loadExistingUrls,
    type RepoRecord,
} from "../csv.ts"

const sample: RepoRecord = {
    repo_author: "acme",
    repo_name: "thing",
    repo_url: "https://github.com/acme/thing",
    stars: "42",
    postid: "1234",
    description: "A thing, with a comma",
    domain: "Code",
    subdomain: "CLI Coding Agent",
    repo_type: "Skill Pack",
    language: "TypeScript",
    platforms: "macOS;Linux",
    targets: "Claude Code;Codex CLI",
    is_resource_list: "false",
}

describe("csv", () => {
    it("CSV_HEADER lists 13 columns in fixed order", () => {
        expect(CSV_COLUMNS).toEqual([
            "repo_author", "repo_name", "repo_url", "stars", "postid", "description",
            "domain", "subdomain", "repo_type", "language", "platforms", "targets", "is_resource_list",
        ])
        expect(CSV_HEADER).toBe(CSV_COLUMNS.join(","))
    })

    it("recordToCsvLine round-trips through parseCsvLine", () => {
        const line = recordToCsvLine(sample)
        const fields = parseCsvLine(line)
        expect(fields).toEqual([
            "acme", "thing", "https://github.com/acme/thing", "42", "1234",
            "A thing, with a comma",
            "Code", "CLI Coding Agent", "Skill Pack", "TypeScript",
            "macOS;Linux", "Claude Code;Codex CLI", "false",
        ])
    })

    it("escapes commas, quotes, and newlines in description", () => {
        const r: RepoRecord = { ...sample, description: 'has "quotes" and\nnewline' }
        const line = recordToCsvLine(r)
        const fields = parseCsvLine(line)
        expect(fields[5]).toBe('has "quotes" and\nnewline')
    })

    it("loadExistingUrls reads repo_url column from a CSV file", async () => {
        const dir = await mkdir(join(tmpdir(), `csv-test-${Date.now()}`), { recursive: true })
        const path = join(dir!, "repos.csv")
        const rowA = recordToCsvLine({ ...sample, repo_url: "https://github.com/a/b" })
        const rowB = recordToCsvLine({ ...sample, repo_url: "https://github.com/c/d" })
        await writeFile(path, [CSV_HEADER, rowA, rowB].join("\n"), "utf8")
        const urls = await loadExistingUrls(path)
        expect(urls.has("https://github.com/a/b")).toBe(true)
        expect(urls.has("https://github.com/c/d")).toBe(true)
        await rm(dir!, { recursive: true, force: true })
    })

    it("loadExistingUrls returns empty set when file does not exist", async () => {
        const urls = await loadExistingUrls(join(tmpdir(), `nonexistent-${Date.now()}.csv`))
        expect(urls.size).toBe(0)
    })
})
