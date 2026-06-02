// src/classify-repo.ts
import type { GeminiClient } from "./classify.ts"
import {
    DOMAINS,
    SUBDOMAINS_BY_DOMAIN,
    REPO_TYPES,
    PLATFORMS,
    TARGETS,
    formatSubdomainsForPrompt,
    type Domain,
    type RepoType,
    type Platform,
    type Target,
} from "./schema.ts"
import type { RepoClassification } from "./types.ts"

export interface RepoForClassification {
    idx: number
    owner: string
    name: string
    ghDescription: string
    language: string | null
    topics: string[]
    tweetText: string
}

interface RawClassification {
    idx: number
    description: string
    domain: string
    subdomain: string
    repo_type: string
    platforms: string[]
    targets: string[]
    is_resource_list: boolean
}

const DOMAIN_SET = new Set<string>(DOMAINS)
const REPO_TYPE_SET = new Set<string>(REPO_TYPES)
const PLATFORM_SET = new Set<string>(PLATFORMS)
const TARGET_SET = new Set<string>(TARGETS)

function buildPrompt(repos: RepoForClassification[]): string {
    const items = repos.map((r) => ({
        idx: r.idx,
        name: `${r.owner}/${r.name}`,
        ghDescription: r.ghDescription,
        language: r.language,
        topics: r.topics,
        tweetContext: r.tweetText.slice(0, 300),
    }))

    return [
        `You classify GitHub repositories on multiple independent facets.`,
        `Return a JSON array. For each repo, emit one object with these keys:`,
        ``,
        `  "idx" (number): the input idx`,
        `  "description" (string): 1-2 sentence summary of what it does and what it's for`,
        `  "domain" (string): one of ${JSON.stringify(DOMAINS)}`,
        `  "subdomain" (string): one of the values from SUBDOMAINS[domain] (see map below)`,
        `  "repo_type" (string): one of ${JSON.stringify(REPO_TYPES)}`,
        `  "platforms" (string[]): subset of ${JSON.stringify(PLATFORMS)}, possibly empty (libraries usually have no platforms)`,
        `  "targets" (string[]): subset of ${JSON.stringify(TARGETS)}, possibly empty (set only when the repo is *for* a specific tool)`,
        `  "is_resource_list" (boolean): true for awesome-lists or curated link/prompt collections`,
        ``,
        `SUBDOMAINS map:`,
        formatSubdomainsForPrompt(),
        ``,
        `Base your answer on the GitHub description, topics, language, and the tweet that linked to the repo.`,
        `If unsure, fall back to "Other" for domain/subdomain/repo_type and empty arrays for platforms/targets.`,
        ``,
        `Repos:`,
        JSON.stringify(items, null, 2),
    ].join("\n")
}

function stripFences(s: string): string {
    const t = s.trim()
    if (t.startsWith("```")) return t.replace(/^```(?:json)?\n?/, "").replace(/```$/, "").trim()
    return t
}

function coerce(raw: RawClassification): RepoClassification {
    const domain: Domain = DOMAIN_SET.has(raw.domain) ? raw.domain as Domain : "Other"
    const subList = SUBDOMAINS_BY_DOMAIN[domain]
    const subdomain = subList.includes(raw.subdomain) ? raw.subdomain : "Other"
    const repo_type: RepoType = REPO_TYPE_SET.has(raw.repo_type) ? raw.repo_type as RepoType : "Library"
    const platforms: Platform[] = Array.isArray(raw.platforms)
        ? raw.platforms.filter((p): p is Platform => PLATFORM_SET.has(p))
        : []
    const targets: Target[] = Array.isArray(raw.targets)
        ? raw.targets.filter((t): t is Target => TARGET_SET.has(t))
        : []
    return {
        domain,
        subdomain,
        repo_type,
        platforms,
        targets,
        is_resource_list: !!raw.is_resource_list,
        description: String(raw.description ?? ""),
    }
}

export async function classifyRepos(
    repos: RepoForClassification[],
    client: GeminiClient,
): Promise<Map<number, RepoClassification>> {
    if (repos.length === 0) return new Map()
    const raw = await client.classify(buildPrompt(repos))
    let parsed: RawClassification[]
    try {
        parsed = JSON.parse(stripFences(raw)) as RawClassification[]
        if (!Array.isArray(parsed)) {
            console.warn(`classifyRepos: response was not an array, got: ${raw.slice(0, 200)}`)
            return new Map()
        }
    } catch (e) {
        console.warn(`classifyRepos: failed to parse response: ${(e as Error).message}: ${raw.slice(0, 200)}`)
        return new Map()
    }
    const out = new Map<number, RepoClassification>()
    for (const item of parsed) {
        if (typeof item.idx !== "number") continue
        out.set(item.idx, coerce(item))
    }
    return out
}
