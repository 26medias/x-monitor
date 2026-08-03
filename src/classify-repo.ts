// src/classify-repo.ts
import type { JsonSchema, LlmClient } from "./llm.ts"
import { parseJsonArray } from "./parse-json.ts"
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

const REPO_SCHEMA: JsonSchema = {
    name: "RepoClassifications",
    schema: {
        type: "array",
        items: {
            type: "object",
            properties: {
                idx: { type: "number" },
                description: { type: "string" },
                domain: { type: "string", enum: [...DOMAINS] },
                // subdomain is domain-dependent, so it cannot be a flat enum;
                // coerce() validates it against SUBDOMAINS_BY_DOMAIN.
                subdomain: { type: "string" },
                repo_type: { type: "string", enum: [...REPO_TYPES] },
                platforms: { type: "array", items: { type: "string", enum: [...PLATFORMS] } },
                targets: { type: "array", items: { type: "string", enum: [...TARGETS] } },
                is_resource_list: { type: "boolean" },
            },
            required: [
                "idx", "description", "domain", "subdomain",
                "repo_type", "platforms", "targets", "is_resource_list",
            ],
            additionalProperties: false,
        },
    },
}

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
    client: LlmClient,
): Promise<Map<number, RepoClassification>> {
    if (repos.length === 0) return new Map()
    const raw = await client.classify(buildPrompt(repos), REPO_SCHEMA)
    const parsed = parseJsonArray(raw)
    if (!parsed.ok) {
        const what = parsed.reason === "parse" ? "failed to parse response" : "response was not an array"
        console.warn(`classifyRepos: ${what}: ${raw.slice(0, 200)}`)
        return new Map()
    }
    if (parsed.via !== "direct") {
        // Early warning that the structured-output contract has stopped holding.
        console.warn(`classifyRepos: recovered the array via "${parsed.via}" rather than a bare response`)
    }
    const out = new Map<number, RepoClassification>()
    for (const entry of parsed.value) {
        // parseJsonArray only type-checks the head, so guard every element.
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue
        const item = entry as Partial<RawClassification>
        if (typeof item.idx !== "number") continue
        out.set(item.idx, coerce(item as RawClassification))
    }
    return out
}

/** Chunk size used by classifyReposBatched; pinned by a test so it cannot drift silently. */
export const REPO_BATCH_SIZE = 20

/** Structural subset of Logger, so this module stays independent of log.ts. */
export interface BatchLogger {
    warn(message: string): void
    error(scope: string, message: string): void
}

/**
 * Classifies repos in batches, renumbering each batch 0..k-1 so the model never
 * sees indices it might "helpfully" renormalise, then mapping results back onto
 * the caller's global indices.
 *
 * Returns null when any batch comes back completely empty — the caller MUST NOT
 * write anything in that case. Nothing has been persisted yet, so the next run
 * simply re-resolves; writing fallback rows instead would pin them permanently
 * via loadExistingUrls.
 */
export async function classifyReposBatched(
    repos: RepoForClassification[],
    client: LlmClient,
    logger: BatchLogger,
): Promise<Map<number, RepoClassification> | null> {
    const out = new Map<number, RepoClassification>()
    for (let start = 0; start < repos.length; start += REPO_BATCH_SIZE) {
        const batch = repos.slice(start, start + REPO_BATCH_SIZE)
        const local = batch.map((repo, i) => ({ ...repo, idx: i }))
        const partial = await classifyRepos(local, client)
        // Count what we ACCEPT, not what came back: a batch whose indices are
        // all out of range contributes nothing, and checking partial.size first
        // would let it through as a "partial" result and write fallback rows.
        // Number.isInteger also stops a fractional idx indexing past the array.
        let accepted = 0
        for (const [localIdx, classification] of partial) {
            if (!Number.isInteger(localIdx) || localIdx < 0 || localIdx >= batch.length) continue
            out.set(batch[localIdx].idx, classification)
            accepted++
        }
        if (accepted === 0) {
            logger.error(
                "classify",
                `classifier returned 0/${batch.length} usable entries for the batch at offset ${start}; skipping CSV write so the next run can retry`,
            )
            return null
        }
    }
    if (out.size < repos.length) {
        logger.warn(`classifier returned ${out.size}/${repos.length} entries; using fallbacks for missing rows`)
    }
    return out
}
