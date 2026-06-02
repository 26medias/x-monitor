import { readFile } from "node:fs/promises"

export interface RepoRecord {
    repo_author: string
    repo_name: string
    repo_url: string
    stars: string
    postid: string
    description: string
    domain: string
    subdomain: string
    repo_type: string
    language: string
    platforms: string         // ";"-separated
    targets: string           // ";"-separated
    is_resource_list: string  // "true" | "false"
}

export const CSV_COLUMNS: readonly (keyof RepoRecord)[] = [
    "repo_author", "repo_name", "repo_url", "stars", "postid", "description",
    "domain", "subdomain", "repo_type", "language", "platforms", "targets", "is_resource_list",
]

export const CSV_HEADER = CSV_COLUMNS.join(",")

export function csvEscape(s: string): string {
    if (/[,"\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
    return s
}

export function recordToCsvLine(r: RepoRecord): string {
    return CSV_COLUMNS.map((col) => csvEscape(r[col])).join(",")
}

export function parseCsvLine(line: string): string[] {
    const fields: string[] = []
    let cur = ""
    let quoted = false
    for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (quoted) {
            if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ }
            else if (ch === '"') quoted = false
            else cur += ch
        } else if (ch === '"') {
            quoted = true
        } else if (ch === ",") {
            fields.push(cur); cur = ""
        } else {
            cur += ch
        }
    }
    fields.push(cur)
    return fields
}

export async function loadExistingUrls(csvPath: string): Promise<Set<string>> {
    const urls = new Set<string>()
    try {
        const lines = (await readFile(csvPath, "utf8")).trim().split("\n").slice(1)
        for (const line of lines) {
            const fields = parseCsvLine(line)
            if (fields.length >= 3) urls.add(fields[2].toLowerCase())
        }
    } catch { /* file doesn't exist yet */ }
    return urls
}
