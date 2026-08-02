// src/reclassify.ts
//
// One-shot backfill: reads data/github-repos.csv (legacy 7-column schema),
// re-classifies every row with the new multi-facet classifier, fetches the
// dominant `language` for each repo from GitHub, writes data/github-repos.v2.csv.
//
// Usage:
//   npm run reclassify           # processes all rows
//   npm run reclassify -- --limit 50   # processes first 50 rows (smoke test)

import "dotenv/config"
import { readFile, writeFile, copyFile, constants } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { makeLlmClient, type LlmClient } from "./llm.ts"
import { classifyRepos, REPO_BATCH_SIZE, type RepoForClassification } from "./classify-repo.ts"
import {
    CSV_HEADER,
    parseCsvLine,
    recordToCsvLine,
    type RepoRecord,
} from "./csv.ts"
import { fetchRepoInfo } from "./resolve-links.ts"
import { Logger } from "./log.ts"

interface LegacyRow {
    repo_author: string
    repo_name: string
    repo_url: string
    stars: string
    postid: string
    description: string
    category: string
}

const LEGACY_COLS = ["repo_author", "repo_name", "repo_url", "stars", "postid", "description", "category"] as const

function parseLimitFlag(argv: string[]): number {
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--limit" && argv[i + 1]) return parseInt(argv[i + 1], 10)
    }
    return Infinity
}

function readLegacyCsv(content: string): LegacyRow[] {
    const lines = content.trim().split("\n")
    if (lines.length < 2) return []
    const headerCols = lines[0].split(",")
    const colIdx: Record<string, number> = {}
    for (const c of LEGACY_COLS) colIdx[c] = headerCols.indexOf(c)
    return lines.slice(1).map((line) => {
        const fields = parseCsvLine(line)
        const row = {} as LegacyRow
        for (const c of LEGACY_COLS) row[c] = colIdx[c] >= 0 ? (fields[colIdx[c]] ?? "") : ""
        return row
    })
}

async function chunked<T, U>(items: T[], size: number, fn: (batch: T[]) => Promise<U[]>): Promise<U[]> {
    const out: U[] = []
    for (let i = 0; i < items.length; i += size) {
        const batch = items.slice(i, i + size)
        const result = await fn(batch)
        out.push(...result)
    }
    return out
}

async function main(): Promise<number> {
    const here = dirname(fileURLToPath(import.meta.url))
    const rootDir = resolve(here, "..")
    const csvPath = join(rootDir, "data", "github-repos.csv")
    const legacyPath = join(rootDir, "data", "github-repos.legacy.csv")
    const v2Path = join(rootDir, "data", "github-repos.v2.csv")
    const logger = new Logger()

    let client: LlmClient
    try {
        client = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }
    const ghToken = process.env.GITHUB_TOKEN
    if (!ghToken) {
        logger.warn(`GITHUB_TOKEN not set — GitHub rate limit is 60/hr; large runs will mostly produce empty language values`)
    }

    const limit = parseLimitFlag(process.argv.slice(2))

    // 1. Backup legacy file
    try {
        await copyFile(csvPath, legacyPath, constants.COPYFILE_EXCL)
        logger.info(`backed up original to ${legacyPath}`)
    } catch (e) {
        logger.error("backup", `cannot back up ${csvPath} to ${legacyPath} (already exists?): ${(e as Error).message}`)
        return 1
    }

    // 2. Read legacy rows
    const content = await readFile(csvPath, "utf8")
    const allRows = readLegacyCsv(content)
    const rows = isFinite(limit) ? allRows.slice(0, limit) : allRows
    logger.info(`reclassifying ${rows.length} of ${allRows.length} rows`)

    // 3. Fetch language for each row from GitHub
    logger.info(`fetching languages from GitHub`)
    const languages = new Map<number, string>()
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        try {
            const info = await fetchRepoInfo(row.repo_author, row.repo_name, ghToken)
            languages.set(i, info?.language ?? "")
            if ((i + 1) % 50 === 0) logger.info(`  fetched ${i + 1}/${rows.length}`)
        } catch {
            languages.set(i, "")
        }
    }

    // 4. Classify in batches of 20 (keeps prompts under Gemini's input limit)
    logger.info(`classifying in batches of ${REPO_BATCH_SIZE} via ${client.provider} (${client.model})`)
    const classified: RepoRecord[] = []

    await chunked(rows.map((row, idx) => ({ row, idx })), REPO_BATCH_SIZE, async (batch) => {
        const forClassifier: RepoForClassification[] = batch.map(({ row, idx }) => ({
            idx,
            owner: row.repo_author,
            name: row.repo_name,
            ghDescription: row.description,   // legacy description is already Gemini-rewritten
            language: languages.get(idx) || null,
            topics: [],
            tweetText: "",
        }))
        const map = await classifyRepos(forClassifier, client)
        for (const { row, idx } of batch) {
            const c = map.get(idx)
            classified.push({
                repo_author: row.repo_author,
                repo_name: row.repo_name,
                repo_url: row.repo_url,
                stars: row.stars,
                postid: row.postid,
                description: c?.description ?? row.description,
                domain: c?.domain ?? "Other",
                subdomain: c?.subdomain ?? "Other",
                repo_type: c?.repo_type ?? "Library",
                language: languages.get(idx) ?? "",
                platforms: (c?.platforms ?? []).join(";"),
                targets: (c?.targets ?? []).join(";"),
                is_resource_list: String(c?.is_resource_list ?? false),
            })
        }
        logger.info(`  classified ${classified.length}/${rows.length}`)
        return []
    })

    // 5. Write v2 CSV
    const out = [CSV_HEADER, ...classified.map(recordToCsvLine)].join("\n") + "\n"
    await writeFile(v2Path, out, "utf8")
    logger.info(`wrote ${classified.length} rows to ${v2Path}`)
    logger.info(`spot-check, then: mv ${v2Path} ${csvPath}`)

    return 0
}

main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1) })
