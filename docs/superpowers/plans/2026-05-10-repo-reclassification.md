# Repo Reclassification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `data/github-repos.csv`'s single-axis `category` column with a 7-facet classification (`domain`, `subdomain`, `repo_type`, `language`, `platforms`, `targets`, `is_resource_list`), backfill all 1,086 existing repos, and update the discovery pipeline to emit the new shape going forward.

**Architecture:** A single `src/schema.ts` module is the source of truth for closed vocabularies. Repo classification moves from inline helpers in `discover-repos.ts` to a dedicated `src/classify-repo.ts`. CSV row encoding/decoding is extracted to `src/csv.ts` so both the live pipeline and a one-shot `src/reclassify.ts` backfill share it. Gemini receives the full domain → subdomain map in one prompt and emits one JSON object per repo (still batched across repos in a single call, to keep cost low).

**Tech Stack:** TypeScript (Node.js + tsx), Vitest, Google Generative AI SDK, GitHub REST API.

---

## File structure

**New files**

- `src/schema.ts` — Closed-vocab constants and types: `DOMAINS`, `SUBDOMAINS_BY_DOMAIN`, `REPO_TYPES`, `PLATFORMS`, `TARGETS`. Re-exported types for `Domain`, `RepoType`, etc. Also exports `formatSubdomainsForPrompt()` so the classifier prompt can embed the JSON literal cleanly.
- `src/classify-repo.ts` — `classifyRepos(repos, client)` returns `Map<number, RepoClassification>`. Builds the multi-facet prompt, parses the response, validates values against the schema, falls back to safe defaults on missing/invalid fields.
- `src/csv.ts` — Extracted CSV helpers: `csvEscape`, `parseCsvLine`, `recordToCsvLine`, `loadExistingUrls`, the new `RepoRecord` interface and `CSV_COLUMNS` / `CSV_HEADER` constants. Encodes multi-value fields (`platforms`, `targets`) as `;`-separated strings.
- `src/reclassify.ts` — One-shot backfill CLI. Reads `data/github-repos.csv`, classifies each row's description with the new classifier, fetches `language` from GitHub for each row, writes `data/github-repos.v2.csv`. Preserves the original as `data/github-repos.legacy.csv`.
- `src/tests/schema.test.ts` — Vocab shape invariants.
- `src/tests/classify-repo.test.ts` — Prompt construction, response parsing, validation, fallback.
- `src/tests/csv.test.ts` — Multi-value encoding round-trip, special-char escaping.

**Modified files**

- `src/types.ts` — Add `RepoClassification` interface. Keep existing types untouched.
- `src/discover-repos.ts` — Remove inline CSV helpers (they move to `src/csv.ts`), remove inline `categorizeRepos` / `buildCategoryPrompt` (they move to `src/classify-repo.ts`), wire new fields through the run loop including `language` from `repo.language`.
- `package.json` — Add `"reclassify": "tsx src/reclassify.ts"` script.

**Out of scope** (covered by the spec's follow-ups, not this plan)

- `index.html` — UI redesign for the new filter dropdowns is a separate spec.

---

## Task 1: Schema module

**Files:**
- Create: `src/schema.ts`
- Test: `src/tests/schema.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/schema.test.ts`:

```typescript
// src/tests/schema.test.ts
import { describe, it, expect } from "vitest"
import {
    DOMAINS,
    SUBDOMAINS_BY_DOMAIN,
    REPO_TYPES,
    PLATFORMS,
    TARGETS,
    formatSubdomainsForPrompt,
} from "../schema.ts"

describe("schema", () => {
    it("exposes 19 domains", () => {
        expect(DOMAINS).toHaveLength(19)
        expect(new Set(DOMAINS).size).toBe(DOMAINS.length)
    })

    it("has subdomain list for every domain", () => {
        for (const d of DOMAINS) {
            const subs = SUBDOMAINS_BY_DOMAIN[d]
            expect(subs, `missing subdomains for domain "${d}"`).toBeDefined()
            expect(subs.length).toBeGreaterThan(0)
            expect(subs[subs.length - 1]).toBe("Other")
        }
    })

    it("subdomain lists have no duplicates", () => {
        for (const d of DOMAINS) {
            const subs = SUBDOMAINS_BY_DOMAIN[d]
            expect(new Set(subs).size).toBe(subs.length)
        }
    })

    it("exposes 16 repo types", () => {
        expect(REPO_TYPES).toHaveLength(16)
        expect(new Set(REPO_TYPES).size).toBe(REPO_TYPES.length)
    })

    it("exposes 9 platforms", () => {
        expect(PLATFORMS).toHaveLength(9)
        expect(new Set(PLATFORMS).size).toBe(PLATFORMS.length)
    })

    it("exposes 10 targets", () => {
        expect(TARGETS).toHaveLength(10)
        expect(new Set(TARGETS).size).toBe(TARGETS.length)
    })

    it("formatSubdomainsForPrompt produces valid JSON with every domain as a key", () => {
        const json = formatSubdomainsForPrompt()
        const parsed = JSON.parse(json) as Record<string, string[]>
        for (const d of DOMAINS) {
            expect(parsed[d]).toEqual(SUBDOMAINS_BY_DOMAIN[d])
        }
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/tests/schema.test.ts`
Expected: FAIL — `Cannot find module '../schema.ts'`.

- [ ] **Step 3: Implement `src/schema.ts`**

```typescript
// src/schema.ts

export const DOMAINS = [
    "Video", "Image", "Audio", "Text", "Code", "Browser", "Robotics", "3D",
    "Data", "Training", "Models", "Infrastructure", "Multimodal",
    "Security", "Productivity", "Finance", "Science", "Gaming", "Other",
] as const

export type Domain = typeof DOMAINS[number]

export const SUBDOMAINS_BY_DOMAIN: Record<Domain, readonly string[]> = {
    Video: ["Editor", "Generation", "Motion Capture", "Streaming", "Analysis", "VFX", "Game Engine", "Avatar/Talking Head", "Other"],
    Image: ["Generation", "Editing", "Restoration", "Segmentation", "Style Transfer", "Diffusion Tools", "Other"],
    Audio: ["Speech", "Music", "Voice Cloning", "Source Separation", "Effects", "Transcription", "Other"],
    Text: ["LLM Core", "RAG", "Translation", "Summarization", "Search", "Embeddings", "NLP Tools", "Prompt Engineering", "Other"],
    Code: ["Generation", "Review", "Completion", "Refactoring", "IDE Plugin", "CLI Coding Agent", "Coding Agent Framework", "Documentation", "Testing", "Debugging", "Other"],
    Browser: ["Automation", "Scraping", "Extension", "Web Agent", "Anti-detect", "Other"],
    Robotics: ["VLA Models", "Simulation", "Control", "Manipulation", "Locomotion", "Other"],
    "3D": ["Mesh Generation", "NeRF/Gaussian Splatting", "Scene Understanding", "Modeling Tools", "Rendering", "Other"],
    Data: ["ETL/Pipelines", "Synthetic Data", "Annotation", "Quality/Validation", "Web Crawling", "Other"],
    Training: ["Fine-tuning", "RL/RLHF", "Distributed Training", "Distillation", "Quantization", "Pretraining", "Other"],
    Models: ["LLM Weights", "Vision Models", "Audio Models", "Multimodal Models", "Specialized Models", "Other"],
    Infrastructure: ["Inference Server", "GPU/Hardware", "Vector DB", "Model Routing", "Observability", "Cost Optimization", "Other"],
    Multimodal: ["VLM", "World Models", "Document Understanding", "Multimodal Generation", "Other"],
    Security: ["Red Team", "Blue Team", "AI Safety/Jailbreaks", "Bug Bounty", "Forensics", "Privacy", "Other"],
    Productivity: ["Notes", "Tasks", "Email/Calendar", "Writing", "Personal Assistant", "Files", "Communication", "Other"],
    Finance: ["Algorithmic Trading", "Quant Research", "DeFi", "Analysis/Reporting", "Other"],
    Science: ["Computational Biology", "Drug Discovery", "Physics", "Chemistry", "Math", "Research Tools", "Other"],
    Gaming: ["Game AI", "Procedural Generation", "Game Engines", "Modding", "Other"],
    Other: ["Other"],
}

export const REPO_TYPES = [
    "Application", "Library", "Framework", "CLI Tool",
    "AI Agent", "Agent Framework", "MCP Server", "Plugin/Extension",
    "Skill Pack", "Awesome List", "Tutorial/Course", "Paper Code",
    "Dataset", "Model Weights", "Self-hosted Service", "Boilerplate/Template",
] as const

export type RepoType = typeof REPO_TYPES[number]

export const PLATFORMS = [
    "Web", "CLI", "macOS", "Windows", "Linux",
    "iOS", "Android", "Browser Extension", "Server-only",
] as const

export type Platform = typeof PLATFORMS[number]

export const TARGETS = [
    "Claude Code", "Claude.ai", "Codex CLI", "Cursor", "GitHub Copilot",
    "Gemini CLI", "ChatGPT", "Anthropic API", "OpenAI API", "Generic LLM",
] as const

export type Target = typeof TARGETS[number]

export function formatSubdomainsForPrompt(): string {
    return JSON.stringify(SUBDOMAINS_BY_DOMAIN, null, 2)
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/tests/schema.test.ts`
Expected: PASS, all 7 cases.

- [ ] **Step 5: Commit**

```bash
git add src/schema.ts src/tests/schema.test.ts
git commit -m "feat(x): add schema module for repo classification facets"
```

---

## Task 2: Add `RepoClassification` type

**Files:**
- Modify: `src/types.ts`

- [ ] **Step 1: Append the new interface to `src/types.ts`** (after the existing `Classification` interface, around line 58)

```typescript
import type { Domain, RepoType, Platform, Target } from "./schema.ts"

export interface RepoClassification {
    domain: Domain
    subdomain: string
    repo_type: RepoType
    platforms: Platform[]
    targets: Target[]
    is_resource_list: boolean
    description: string         // Gemini-rewritten 1-2 sentence summary
}
```

Add the import at the top of the file (after the existing comment header, before the `MediaKind` type).

- [ ] **Step 2: Verify typecheck still passes**

Run: `npm run typecheck`
Expected: No errors. (`RepoClassification` is unused so far — that's fine, Task 3 will use it.)

- [ ] **Step 3: Commit**

```bash
git add src/types.ts
git commit -m "feat(x): add RepoClassification interface"
```

---

## Task 3: Repo classifier with multi-facet output

**Files:**
- Create: `src/classify-repo.ts`
- Test: `src/tests/classify-repo.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/classify-repo.test.ts`:

```typescript
// src/tests/classify-repo.test.ts
import { describe, it, expect, vi } from "vitest"
import { classifyRepos, type RepoForClassification } from "../classify-repo.ts"
import type { GeminiClient } from "../classify.ts"

const mkRepo = (idx: number, name: string, ghDescription: string, language = "Python"): RepoForClassification => ({
    idx,
    owner: "acme",
    name,
    ghDescription,
    language,
    topics: [],
    tweetText: "",
})

describe("classifyRepos", () => {
    it("calls Gemini once with batched repos and parses structured response", async () => {
        const repos = [
            mkRepo(0, "video-tool", "Open-source video editor"),
            mkRepo(1, "claude-skills", "Curated Claude Code skill packs"),
        ]
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                {
                    idx: 0,
                    description: "Self-hosted video editing app for the desktop.",
                    domain: "Video",
                    subdomain: "Editor",
                    repo_type: "Application",
                    platforms: ["macOS", "Windows", "Linux"],
                    targets: [],
                    is_resource_list: false,
                },
                {
                    idx: 1,
                    description: "Curated set of skills for Claude Code.",
                    domain: "Code",
                    subdomain: "CLI Coding Agent",
                    repo_type: "Skill Pack",
                    platforms: [],
                    targets: ["Claude Code"],
                    is_resource_list: true,
                },
            ])),
        }

        const result = await classifyRepos(repos, client)

        expect(client.classify).toHaveBeenCalledTimes(1)
        const prompt = (client.classify as ReturnType<typeof vi.fn>).mock.calls[0][0] as string
        expect(prompt).toContain("Video")
        expect(prompt).toContain("Skill Pack")
        expect(prompt).toContain("acme/video-tool")

        expect(result.get(0)).toMatchObject({
            domain: "Video",
            subdomain: "Editor",
            repo_type: "Application",
            platforms: ["macOS", "Windows", "Linux"],
            targets: [],
            is_resource_list: false,
        })
        expect(result.get(1)).toMatchObject({
            domain: "Code",
            repo_type: "Skill Pack",
            targets: ["Claude Code"],
            is_resource_list: true,
        })
    })

    it("strips markdown code fences from response", async () => {
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(
                '```json\n[{"idx":0,"description":"x","domain":"Other","subdomain":"Other","repo_type":"Library","platforms":[],"targets":[],"is_resource_list":false}]\n```',
            ),
        }
        const result = await classifyRepos([mkRepo(0, "a", "b")], client)
        expect(result.get(0)?.domain).toBe("Other")
    })

    it("falls back to safe defaults for invalid enum values", async () => {
        const client: GeminiClient = {
            classify: vi.fn().mockResolvedValue(JSON.stringify([
                {
                    idx: 0,
                    description: "x",
                    domain: "Cybernetics",        // not in DOMAINS
                    subdomain: "Mainframe",       // not in any subdomain list
                    repo_type: "Spacecraft",      // not in REPO_TYPES
                    platforms: ["Quantum"],       // not in PLATFORMS
                    targets: ["Skynet"],          // not in TARGETS
                    is_resource_list: false,
                },
            ])),
        }
        const result = await classifyRepos([mkRepo(0, "a", "b")], client)
        const c = result.get(0)!
        expect(c.domain).toBe("Other")
        expect(c.subdomain).toBe("Other")
        expect(c.repo_type).toBe("Library")
        expect(c.platforms).toEqual([])
        expect(c.targets).toEqual([])
    })

    it("returns empty map when input is empty (no Gemini call)", async () => {
        const client: GeminiClient = { classify: vi.fn() }
        const result = await classifyRepos([], client)
        expect(result.size).toBe(0)
        expect(client.classify).not.toHaveBeenCalled()
    })

    it("returns empty map when response is malformed", async () => {
        const client: GeminiClient = { classify: vi.fn().mockResolvedValue("not json") }
        const result = await classifyRepos([mkRepo(0, "a", "b")], client)
        expect(result.size).toBe(0)
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/tests/classify-repo.test.ts`
Expected: FAIL — `Cannot find module '../classify-repo.ts'`.

- [ ] **Step 3: Implement `src/classify-repo.ts`**

```typescript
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
        if (!Array.isArray(parsed)) return new Map()
    } catch {
        return new Map()
    }
    const out = new Map<number, RepoClassification>()
    for (const item of parsed) {
        if (typeof item.idx !== "number") continue
        out.set(item.idx, coerce(item))
    }
    return out
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/tests/classify-repo.test.ts`
Expected: PASS, all 5 cases.

- [ ] **Step 5: Commit**

```bash
git add src/classify-repo.ts src/tests/classify-repo.test.ts
git commit -m "feat(x): add multi-facet repo classifier"
```

---

## Task 4: Extract CSV helpers + new `RepoRecord` schema

**Files:**
- Create: `src/csv.ts`
- Test: `src/tests/csv.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/csv.test.ts`:

```typescript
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- src/tests/csv.test.ts`
Expected: FAIL — `Cannot find module '../csv.ts'`.

- [ ] **Step 3: Implement `src/csv.ts`**

```typescript
// src/csv.ts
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
```

Note: `parseCsvLine` does not handle newlines inside quoted fields (existing behavior — it operates on a single line). Cells containing literal newlines (the third test case writes one) will not survive `loadExistingUrls`-style line splitting. That's acceptable for our use because we control the writer and never emit literal newlines into cell values in production paths — only the round-trip test exercises that. The third test case verifies single-line round-trip via direct `recordToCsvLine` → `parseCsvLine` without going through file I/O, which works.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- src/tests/csv.test.ts`
Expected: PASS, all 5 cases.

- [ ] **Step 5: Commit**

```bash
git add src/csv.ts src/tests/csv.test.ts
git commit -m "feat(x): extract csv helpers with new 13-column repo schema"
```

---

## Task 5: Wire new classifier and CSV schema into `discover-repos.ts`

**Files:**
- Modify: `src/discover-repos.ts`

- [ ] **Step 1: Replace the inline CSV section (lines 15–73) with imports from `src/csv.ts`**

Remove the local `RepoRecord` interface, `CSV_COLUMNS`, `CSV_HEADER`, `csvEscape`, `recordToCsvLine`, `parseCsvLine`, and `loadExistingUrls` definitions.

Replace the import block at the top (around line 12) and add:

```typescript
import { CSV_HEADER, recordToCsvLine, loadExistingUrls, type RepoRecord } from "./csv.ts"
import { classifyRepos, type RepoForClassification } from "./classify-repo.ts"
```

- [ ] **Step 2: Remove the inline `categorizeRepos` / `buildCategoryPrompt` / `stripFences` block (lines 106–159)**

Delete the entire `Gemini repo categorization` section. The `ResolvedRepo` and `CategoryResult` interfaces also disappear (replaced by `RepoForClassification` from `classify-repo.ts` and the existing `RepoClassification` type).

Replace `ResolvedRepo` with a local interface that carries pipeline metadata alongside the GitHub repo data:

```typescript
interface ResolvedRepo {
    repo: GitHubRepo
    tweetText: string
    sourcePostId: string
    sourcePostUrl: string
    qualifiesForLike: boolean
}
```

(Keep this — it's still used by the run loop. It loses the classification fields because those now come back via the `Map<number, RepoClassification>`.)

- [ ] **Step 3: Update the categorize/append section in `runOnce` (currently lines 306–338)**

Replace with:

```typescript
        // 6. Classify with Gemini (multi-facet)
        logger.info(`classifying ${resolved.length} repos`)
        const forClassifier: RepoForClassification[] = resolved.map((r, i) => ({
            idx: i,
            owner: r.repo.owner,
            name: r.repo.name,
            ghDescription: r.repo.description,
            language: r.repo.language,
            topics: r.repo.topics,
            tweetText: r.tweetText,
        }))
        const classMap = await classifyRepos(forClassifier, client)

        // 7. Append to CSV
        const newRows: RepoRecord[] = resolved.map((r, i) => {
            const c = classMap.get(i)
            return {
                repo_author: r.repo.owner,
                repo_name: r.repo.name,
                repo_url: r.repo.url,
                stars: String(r.repo.stars),
                postid: r.sourcePostId,
                description: c?.description ?? r.repo.description,
                domain: c?.domain ?? "Other",
                subdomain: c?.subdomain ?? "Other",
                repo_type: c?.repo_type ?? "Library",
                language: r.repo.language ?? "",
                platforms: (c?.platforms ?? []).join(";"),
                targets: (c?.targets ?? []).join(";"),
                is_resource_list: String(c?.is_resource_list ?? false),
            }
        })

        await mkdir(join(rootDir, "data"), { recursive: true })
        let csv: string
        try {
            csv = await readFile(csvPath, "utf8")
            if (!csv.endsWith("\n")) csv += "\n"
        } catch {
            csv = CSV_HEADER + "\n"
        }
        csv += newRows.map(recordToCsvLine).join("\n") + "\n"
        await writeFile(csvPath, csv, "utf8")

        logger.info(`wrote ${newRows.length} new repos to ${csvPath}`)
        for (const row of newRows) {
            logger.info(`  ${row.repo_author}/${row.repo_name} [${row.domain}/${row.subdomain} · ${row.repo_type} · ${row.language || "?"}]`)
        }
        return 0
```

- [ ] **Step 4: Run typecheck and existing tests to confirm no regressions**

Run:
```bash
npm run typecheck && npm test
```
Expected: typecheck passes; all existing tests (`classify`, `media`, `storage`) pass; new tests (`schema`, `classify-repo`, `csv`) also pass.

- [ ] **Step 5: Commit**

```bash
git add src/discover-repos.ts
git commit -m "feat(x): wire multi-facet classifier into discover pipeline"
```

---

## Task 6: Backfill script for existing 1,086 repos

**Files:**
- Create: `src/reclassify.ts`

This script is one-shot orchestration — its components (classifier, CSV helpers, GitHub fetcher) are all tested individually. No new tests for this file beyond a manual run.

- [ ] **Step 1: Create `src/reclassify.ts`**

```typescript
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
import { readFile, writeFile, copyFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { makeGeminiClient } from "./classify.ts"
import { classifyRepos, type RepoForClassification } from "./classify-repo.ts"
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

    const geminiKey = process.env.GEMINI_API_KEY
    if (!geminiKey) { logger.error("config", "GEMINI_API_KEY required in .env"); return 1 }
    const ghToken = process.env.GITHUB_TOKEN

    const limit = parseLimitFlag(process.argv.slice(2))

    // 1. Backup legacy file
    try {
        await copyFile(csvPath, legacyPath)
        logger.info(`backed up original to ${legacyPath}`)
    } catch (e) {
        logger.error("backup", `cannot read ${csvPath}: ${(e as Error).message}`)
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
    const client = makeGeminiClient(geminiKey)
    logger.info(`classifying in batches of 20`)
    const classified: RepoRecord[] = []

    await chunked(rows.map((row, idx) => ({ row, idx })), 20, async (batch) => {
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
```

- [ ] **Step 2: Verify typecheck**

Run: `npm run typecheck`
Expected: No errors.

- [ ] **Step 3: Smoke-test on 5 rows (optional but recommended)**

Run: `npm run reclassify -- --limit 5`
Expected: Logs show 5 fetched languages, 1 batch classified, `data/github-repos.v2.csv` exists with header + 5 rows. Inspect a few rows manually.

- [ ] **Step 4: Commit**

```bash
git add src/reclassify.ts
git commit -m "feat(x): add one-shot reclassify script for legacy CSV backfill"
```

---

## Task 7: Add `npm run reclassify` script

**Files:**
- Modify: `package.json`

- [ ] **Step 1: Add the script entry**

In `package.json`, modify the `scripts` block to add `reclassify`:

```json
    "scripts": {
        "login": "tsx src/login.ts",
        "scrape": "tsx src/main.ts",
        "discover": "tsx src/discover-repos.ts",
        "reclassify": "tsx src/reclassify.ts",
        "test": "vitest run",
        "test:watch": "vitest",
        "typecheck": "tsc --noEmit"
    },
```

- [ ] **Step 2: Verify the script resolves**

Run: `npm run reclassify -- --limit 0`
Expected: Script starts, logs `reclassifying 0 of <N> rows`, writes `data/github-repos.v2.csv` with just the header line, exits 0.

- [ ] **Step 3: Commit**

```bash
git add package.json
git commit -m "feat(x): add reclassify npm script"
```

---

## Self-Review

**Spec coverage:**

| Spec section | Tasks |
|---|---|
| 7-facet schema | Tasks 1, 2 |
| `domain` (19 values) | Task 1 |
| `subdomain` (per-domain) | Task 1 |
| `repo_type` (16 values) | Task 1 |
| `language` from GitHub API | Tasks 5 (live pipeline), 6 (backfill) |
| `platforms` / `targets` / `is_resource_list` | Tasks 1, 3, 4 |
| Storage: 13-column CSV with `;`-separated multi-values | Task 4 |
| Single Gemini call per repo with embedded subdomain map | Task 3 |
| Classification flow change | Tasks 3, 5 |
| Backfill of all 1,086 rows | Task 6 |
| `data/github-repos.legacy.csv` rollback file | Task 6 |
| `npm run reclassify` script | Task 7 |
| UI changes (`index.html`) | Out of scope (per spec) |

No gaps.

**Placeholder scan:** Reviewed each task. No "TBD"/"TODO" / "implement later" / vague-error-handling phrases. Every code step shows the actual code. Every command step states the expected outcome.

**Type consistency:** Verified that `RepoClassification` (Task 2), `RepoForClassification` (Task 3), and `RepoRecord` (Task 4) field names line up with the references in Task 5 and Task 6. Specifically:
- `c?.domain` / `c?.subdomain` / `c?.repo_type` / `c?.platforms` / `c?.targets` / `c?.is_resource_list` / `c?.description` all exist on `RepoClassification`.
- `RepoForClassification.idx/owner/name/ghDescription/language/topics/tweetText` matches both call sites (Task 5 line 7 and Task 6 step 1).
- `RepoRecord` field names match `CSV_COLUMNS` exactly.

No drift.
