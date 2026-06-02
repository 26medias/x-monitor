// src/awesome/data.ts
import { readFile } from "node:fs/promises"
import { CSV_COLUMNS, parseCsvLine, type RepoRecord } from "../csv.ts"
import { DOMAINS, REPO_TYPES, SUBDOMAINS_BY_DOMAIN, type Domain } from "../schema.ts"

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
export interface NamedGroup { name: string; repos: AwesomeRepo[] }
export interface SubGroup { subdomain: string; repos: AwesomeRepo[] }
export interface DomainGroup { domain: string; total: number; subgroups: SubGroup[] }

function schemaIndexOf(list: readonly string[], value: string): number {
    const i = list.indexOf(value)
    return i === -1 ? list.length : i
}

function groupBy(repos: AwesomeRepo[], key: (r: AwesomeRepo) => string): Map<string, AwesomeRepo[]> {
    const map = new Map<string, AwesomeRepo[]>()
    for (const r of repos) {
        const k = key(r)
        if (!map.has(k)) map.set(k, [])
        map.get(k)!.push(r)
    }
    return map
}

export function byDomain(tools: AwesomeRepo[]): DomainGroup[] {
    const out: DomainGroup[] = []
    for (const domain of DOMAINS) {
        const inDomain = tools.filter(r => r.domain === domain)
        if (inDomain.length === 0) continue
        const order = SUBDOMAINS_BY_DOMAIN[domain as Domain]
        const subMap = groupBy(inDomain, r => r.subdomain || "Other")
        const subgroups = [...subMap.entries()]
            .map(([subdomain, repos]) => ({ subdomain, repos: sorted(repos) }))
            .sort((a, b) =>
                schemaIndexOf(order, a.subdomain) - schemaIndexOf(order, b.subdomain)
                || a.subdomain.localeCompare(b.subdomain, "en-US"))
        out.push({ domain, total: inDomain.length, subgroups })
    }
    return out
}

export function byType(tools: AwesomeRepo[]): NamedGroup[] {
    return [...groupBy(tools, r => r.type).entries()]
        .map(([name, repos]) => ({ name, repos: sorted(repos) }))
        .sort((a, b) => schemaIndexOf(REPO_TYPES, a.name) - schemaIndexOf(REPO_TYPES, b.name))
}

export function byLanguage(tools: AwesomeRepo[]): NamedGroup[] {
    const groups = [...groupBy(tools, r => r.language || "Unknown").entries()]
        .map(([name, repos]) => ({ name, repos: sorted(repos) }))
    groups.sort((a, b) => {
        if (a.name === "Unknown") return 1
        if (b.name === "Unknown") return -1
        if (b.repos.length !== a.repos.length) return b.repos.length - a.repos.length
        return a.name.localeCompare(b.name, "en-US")
    })
    return groups
}

export function byTarget(tools: AwesomeRepo[]): NamedGroup[] {
    const map = new Map<string, AwesomeRepo[]>()
    for (const r of tools) {
        for (const t of r.targets) {
            if (!map.has(t)) map.set(t, [])
            map.get(t)!.push(r)
        }
    }
    return [...map.entries()]
        .map(([name, repos]) => ({ name, repos: sorted(repos) }))
        .sort((a, b) => b.repos.length - a.repos.length || a.name.localeCompare(b.name, "en-US"))
}

export function topStarred(tools: AwesomeRepo[], n: number): AwesomeRepo[] {
    return sorted(tools).slice(0, n)
}

export function resourceListsByDomain(lists: AwesomeRepo[]): NamedGroup[] {
    const out: NamedGroup[] = []
    for (const domain of DOMAINS) {
        const repos = sorted(lists.filter(r => r.domain === domain))
        if (repos.length) out.push({ name: domain, repos })
    }
    return out
}
