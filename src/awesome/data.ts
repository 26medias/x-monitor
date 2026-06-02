// src/awesome/data.ts
import { readFile } from "node:fs/promises"
import { CSV_COLUMNS, parseCsvLine, type RepoRecord } from "../csv.ts"

export const MIN_STARS = 10

export interface AwesomeRepo {
    author: string
    name: string
    url: string
    stars: number
    description: string
    domain: string
    subdomain: string
    type: string
    language: string
    targets: string[]
}

export interface Dataset {
    tools: AwesomeRepo[]
    resourceLists: AwesomeRepo[]
}

export function parseStars(s: string): number {
    const v = parseInt((s || "").replace(/[^0-9]/g, ""), 10)
    return Number.isNaN(v) ? 0 : v
}

export async function loadRepoRecords(csvPath: string): Promise<RepoRecord[]> {
    const text = await readFile(csvPath, "utf8")
    const lines = text.trim().split("\n")
    const out: RepoRecord[] = []
    for (const line of lines.slice(1)) {
        const fields = parseCsvLine(line)
        if (fields.length < CSV_COLUMNS.length) continue
        const rec = {} as RepoRecord
        CSV_COLUMNS.forEach((col, i) => { rec[col] = fields[i] ?? "" })
        out.push(rec)
    }
    return out
}

export function toAwesomeRepo(r: RepoRecord): AwesomeRepo {
    return {
        author: r.repo_author,
        name: r.repo_name,
        url: r.repo_url,
        stars: parseStars(r.stars),
        description: r.description,
        domain: r.domain,
        subdomain: r.subdomain,
        type: r.repo_type,
        language: r.language,
        targets: r.targets ? r.targets.split(";").map(s => s.trim()).filter(Boolean) : [],
    }
}

export function buildDataset(records: RepoRecord[]): Dataset {
    const tools: AwesomeRepo[] = []
    const resourceLists: AwesomeRepo[] = []
    for (const r of records) {
        const repo = toAwesomeRepo(r)
        if (repo.stars < MIN_STARS) continue
        if (r.is_resource_list === "true") resourceLists.push(repo)
        else tools.push(repo)
    }
    return { tools, resourceLists }
}

export function compareRepos(a: AwesomeRepo, b: AwesomeRepo): number {
    if (b.stars !== a.stars) return b.stars - a.stars
    const n = a.name.localeCompare(b.name, "en-US", { sensitivity: "base" })
    if (n !== 0) return n
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0
}

export function sorted(repos: AwesomeRepo[]): AwesomeRepo[] {
    return [...repos].sort(compareRepos)
}
