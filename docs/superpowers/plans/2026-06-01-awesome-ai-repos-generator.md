# awesome-ai-repos Generator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A zero-LLM script in the x-monitor project that transforms `data/github-repos.csv` into a cross-linked set of "awesome list" markdown files published to `../awesome-ai-repos`.

**Architecture:** Three pure-ish modules under `src/awesome/`: `data.ts` (load + normalize + filter + group), `render.ts` (markdown string templates, slugs, anchors, escaping), `build.ts` (assemble pages + write files + CLI). All grouping/rendering is deterministic so regeneration is byte-stable. Reuses `parseCsvLine`/`CSV_COLUMNS` from `src/csv.ts` and the taxonomy from `src/schema.ts`.

**Tech Stack:** TypeScript (ESM, `.ts` import specifiers), `tsx` runner, `vitest`. 4-space indentation. Tests in `src/tests/**/*.test.ts`.

**Reference spec:** `docs/superpowers/specs/2026-06-01-awesome-ai-repos-generator-design.md`

---

## File Structure

- Create: `src/awesome/data.ts` — CSV loading, `AwesomeRepo` normalization, `≥10` star filter, deterministic ordering, grouping helpers.
- Create: `src/awesome/render.ts` — `fileSlug`, `headingAnchor`, `escapeText`, `formatStars`, `entryLine`, `listSection`, `page`.
- Create: `src/awesome/build.ts` — page assembly (`buildAllPages`), file writing with stale-file cleanup, `--out` CLI, `main()`.
- Create: `src/tests/awesome-data.test.ts` — tests for `data.ts`.
- Create: `src/tests/awesome-render.test.ts` — tests for `render.ts`.
- Create: `src/tests/awesome-build.test.ts` — smoke test for `buildAllPages`.
- Modify: `package.json` — add `"build:awesome": "tsx src/awesome/build.ts"` script.

---

## Task 1: data.ts — load, normalize, filter

**Files:**
- Create: `src/awesome/data.ts`
- Test: `src/tests/awesome-data.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/awesome-data.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-data`
Expected: FAIL — cannot resolve `../awesome/data.ts`.

- [ ] **Step 3: Write minimal implementation**

Create `src/awesome/data.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-data`
Expected: PASS (4 describe blocks green).

- [ ] **Step 5: Commit**

```bash
git add src/awesome/data.ts src/tests/awesome-data.test.ts
git commit -m "feat(awesome): CSV load, normalize, star filter"
```

---

## Task 2: data.ts — deterministic ordering

**Files:**
- Modify: `src/awesome/data.ts`
- Test: `src/tests/awesome-data.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/tests/awesome-data.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-data`
Expected: FAIL — `compareRepos`/`sorted` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/awesome/data.ts`:

```ts
export function compareRepos(a: AwesomeRepo, b: AwesomeRepo): number {
    if (b.stars !== a.stars) return b.stars - a.stars
    const n = a.name.localeCompare(b.name, "en-US", { sensitivity: "base" })
    if (n !== 0) return n
    return a.url < b.url ? -1 : a.url > b.url ? 1 : 0
}

export function sorted(repos: AwesomeRepo[]): AwesomeRepo[] {
    return [...repos].sort(compareRepos)
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-data`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/data.ts src/tests/awesome-data.test.ts
git commit -m "feat(awesome): deterministic total order"
```

---

## Task 3: data.ts — grouping helpers

**Files:**
- Modify: `src/awesome/data.ts`
- Test: `src/tests/awesome-data.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/tests/awesome-data.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-data`
Expected: FAIL — grouping functions not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/awesome/data.ts`:

```ts
import { DOMAINS, REPO_TYPES, SUBDOMAINS_BY_DOMAIN, type Domain } from "../schema.ts"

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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-data`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/data.ts src/tests/awesome-data.test.ts
git commit -m "feat(awesome): domain/type/language/target grouping"
```

---

## Task 4: render.ts — slugs, anchors, escaping, stars

**Files:**
- Create: `src/awesome/render.ts`
- Test: `src/tests/awesome-render.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/awesome-render.test.ts`:

```ts
// src/tests/awesome-render.test.ts
import { describe, it, expect } from "vitest"
import { fileSlug, headingAnchor, escapeText, formatStars } from "../awesome/render.ts"
import { DOMAINS, REPO_TYPES, SUBDOMAINS_BY_DOMAIN } from "../schema.ts"

describe("fileSlug", () => {
    it("lowercases, hyphenates spaces and slashes, strips other punctuation", () => {
        expect(fileSlug("3D")).toBe("3d")
        expect(fileSlug("CLI Tool")).toBe("cli-tool")
        expect(fileSlug("Plugin/Extension")).toBe("plugin-extension")
        expect(fileSlug("Self-hosted Service")).toBe("self-hosted-service")
    })
    it("is collision-free across all domain and type names", () => {
        const names = [...DOMAINS, ...REPO_TYPES]
        const slugs = names.map(fileSlug)
        expect(new Set(slugs).size).toBe(slugs.length)
    })
})

describe("headingAnchor (GitHub GFM slugger)", () => {
    it("strips slashes with no separator, matching GitHub", () => {
        expect(headingAnchor("Avatar/Talking Head")).toBe("avatartalking-head")
        expect(headingAnchor("RL/RLHF")).toBe("rlrlhf")
        expect(headingAnchor("NeRF/Gaussian Splatting")).toBe("nerfgaussian-splatting")
        expect(headingAnchor("Email/Calendar")).toBe("emailcalendar")
    })
    it("disambiguates duplicate headings via a shared seen map", () => {
        const seen = new Map<string, number>()
        expect(headingAnchor("C++", seen)).toBe("c")
        expect(headingAnchor("C", seen)).toBe("c-1")
        expect(headingAnchor("C#", seen)).toBe("c-2")
    })
    it("yields unique anchors for every subdomain within each domain (no README deep-link collisions)", () => {
        for (const domain of DOMAINS) {
            const anchors = SUBDOMAINS_BY_DOMAIN[domain].map(s => headingAnchor(s))
            expect(new Set(anchors).size, `collision in ${domain}`).toBe(anchors.length)
        }
    })
})

describe("escapeText", () => {
    it("flattens whitespace and escapes markdown-active characters", () => {
        expect(escapeText("a\nb   c")).toBe("a b c")
        expect(escapeText("use `code` and *bold* _x_ [y]"))
            .toBe("use \\`code\\` and \\*bold\\* \\_x\\_ \\[y\\]")
    })
})

describe("formatStars", () => {
    it("uses en-US thousands separators regardless of host locale", () => {
        expect(formatStars(1234)).toBe("1,234")
        expect(formatStars(42)).toBe("42")
        expect(formatStars(499288)).toBe("499,288")
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-render`
Expected: FAIL — cannot resolve `../awesome/render.ts`.

- [ ] **Step 3: Write minimal implementation**

Create `src/awesome/render.ts`:

```ts
// src/awesome/render.ts
import type { AwesomeRepo } from "./data.ts"

export const BANNER = "<!-- generated by npm run build:awesome — do not edit -->"

export function fileSlug(name: string): string {
    return name
        .toLowerCase()
        .replace(/[\s/]+/g, "-")
        .replace(/[^a-z0-9-]/g, "")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
}

export function headingAnchor(text: string, seen?: Map<string, number>): string {
    let anchor = text
        .toLowerCase()
        .replace(/[^a-z0-9 _-]/g, "")
        .replace(/ /g, "-")
    if (seen) {
        const n = seen.get(anchor) ?? 0
        seen.set(anchor, n + 1)
        if (n > 0) anchor = `${anchor}-${n}`
    }
    return anchor
}

export function escapeText(s: string): string {
    return s
        .replace(/\s+/g, " ")
        .trim()
        .replace(/([\\`*_\[\]])/g, "\\$1")
}

export function formatStars(n: number): string {
    return n.toLocaleString("en-US")
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-render`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/render.ts src/tests/awesome-render.test.ts
git commit -m "feat(awesome): file slugs, GFM anchors, escaping, star format"
```

---

## Task 5: render.ts — entry lines, sections, page wrapper

**Files:**
- Modify: `src/awesome/render.ts`
- Test: `src/tests/awesome-render.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/tests/awesome-render.test.ts`:

```ts
import { entryLine, listSection, page } from "../awesome/render.ts"
import type { AwesomeRepo } from "../awesome/data.ts"

const repo = (over: Partial<AwesomeRepo>): AwesomeRepo => ({
    author: "acme", name: "thing", url: "https://github.com/acme/thing", stars: 1234,
    description: "Does things", domain: "Code", subdomain: "Generation", type: "Library",
    language: "Python", targets: [], ...over,
})

describe("entryLine", () => {
    it("renders author/name link, stars, language, tag, description", () => {
        expect(entryLine(repo({}), "Library")).toBe(
            "- [acme/thing](https://github.com/acme/thing) — ⭐ 1,234 · `Python` · Library — Does things",
        )
    })
    it("omits the language span when language is empty", () => {
        expect(entryLine(repo({ language: "" }), "Library")).toBe(
            "- [acme/thing](https://github.com/acme/thing) — ⭐ 1,234 · Library — Does things",
        )
    })
    it("escapes markdown-active characters in name and description", () => {
        const line = entryLine(repo({ name: "a_b[c]", description: "x `y` z" }), "Library")
        expect(line).toContain("acme/a\\_b\\[c\\]")
        expect(line).toContain("x \\`y\\` z")
    })
})

describe("listSection", () => {
    it("emits a heading then one bullet per repo using the tag function", () => {
        const out = listSection("Generation", [repo({ name: "one" }), repo({ name: "two" })], r => r.type)
        expect(out.startsWith("## Generation\n\n")).toBe(true)
        expect(out.split("\n").filter(l => l.startsWith("- ")).length).toBe(2)
    })
})

describe("page", () => {
    it("wraps body with banner, title, back link", () => {
        const out = page({ title: "Code (3)", body: "## X\n\n- a\n", backTo: "../README.md" })
        expect(out.startsWith("<!-- generated by npm run build:awesome — do not edit -->")).toBe(true)
        expect(out).toContain("# Code (3)")
        expect(out).toContain("[↑ Back to index](../README.md)")
        expect(out.endsWith("\n")).toBe(true)
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-render`
Expected: FAIL — `entryLine`/`listSection`/`page` not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/awesome/render.ts`:

```ts
export function entryLine(repo: AwesomeRepo, tag: string): string {
    const meta = [`⭐ ${formatStars(repo.stars)}`]
    if (repo.language) meta.push(`\`${repo.language}\``)
    if (tag) meta.push(escapeText(tag))
    const name = escapeText(`${repo.author}/${repo.name}`)
    const desc = escapeText(repo.description)
    const tail = desc ? ` — ${desc}` : ""
    return `- [${name}](${repo.url}) — ${meta.join(" · ")}${tail}`
}

export function listSection(title: string, repos: AwesomeRepo[], tagFn: (r: AwesomeRepo) => string): string {
    const lines = repos.map(r => entryLine(r, tagFn(r)))
    return `## ${title}\n\n${lines.join("\n")}\n`
}

export function page(opts: { title: string; intro?: string; body: string; backTo: string }): string {
    const lines = [BANNER, "", `# ${opts.title}`, ""]
    if (opts.intro) lines.push(opts.intro, "")
    lines.push(`[↑ Back to index](${opts.backTo})`, "", opts.body)
    let out = lines.join("\n")
    if (!out.endsWith("\n")) out += "\n"
    return out
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-render`
Expected: PASS.

Note: the `⭐ 1,234` literal in the test contains the U+2B50 emoji and a normal comma — copy it exactly. If your editor mangles the emoji, assert with `expect(line).toContain("1,234")` instead.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/render.ts src/tests/awesome-render.test.ts
git commit -m "feat(awesome): entry lines, sections, page wrapper"
```

---

## Task 6: build.ts — page assembly

**Files:**
- Create: `src/awesome/build.ts`
- Test: `src/tests/awesome-build.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/awesome-build.test.ts`:

```ts
// src/tests/awesome-build.test.ts
import { describe, it, expect } from "vitest"
import { buildAllPages } from "../awesome/build.ts"
import type { Dataset, AwesomeRepo } from "../awesome/data.ts"
import { BANNER } from "../awesome/render.ts"

const repo = (over: Partial<AwesomeRepo>): AwesomeRepo => ({
    author: "acme", name: "thing", url: "https://github.com/acme/thing", stars: 100,
    description: "Does things", domain: "Code", subdomain: "Generation", type: "Library",
    language: "Python", targets: ["Claude Code"], ...over,
})

const dataset: Dataset = {
    tools: [
        repo({ name: "alpha", domain: "Code", subdomain: "Generation", type: "Library", stars: 300 }),
        repo({ name: "beta", domain: "Code", subdomain: "Other", type: "CLI Tool", stars: 200, language: "" }),
        repo({ name: "gamma", domain: "Other", subdomain: "Other", type: "Application", stars: 150, targets: [] }),
    ],
    resourceLists: [repo({ name: "awesome-x", domain: "Code", type: "Awesome List", stars: 999 })],
}

describe("buildAllPages", () => {
    const files = buildAllPages(dataset)

    it("produces the expected file set", () => {
        const paths = [...files.keys()].sort()
        expect(paths).toContain("README.md")
        expect(paths).toContain("domains/code.md")
        expect(paths).toContain("domains/other.md")
        expect(paths).toContain("types/library.md")
        expect(paths).toContain("by-language.md")
        expect(paths).toContain("by-target.md")
        expect(paths).toContain("top-starred.md")
        expect(paths).toContain("resource-lists.md")
    })

    it("every generated file starts with the banner", () => {
        for (const [path, content] of files) {
            expect(content.startsWith(BANNER), `${path} missing banner`).toBe(true)
        }
    })

    it("README links to a domain file and a subdomain anchor", () => {
        const readme = files.get("README.md")!
        expect(readme).toContain("(domains/code.md)")
        expect(readme).toContain("domains/code.md#generation")
    })

    it("the Other domain page is flat (no line is a ## heading)", () => {
        const lines = files.get("domains/other.md")!.split("\n")
        expect(lines.some(l => l.startsWith("## "))).toBe(false)
    })

    it("resource lists never appear in tool pages", () => {
        expect(files.get("domains/code.md")!).not.toContain("awesome-x")
        expect(files.get("resource-lists.md")!).toContain("awesome-x")
    })

    it("by-target excludes untargeted repos", () => {
        expect(files.get("by-target.md")!).not.toContain("gamma")
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-build`
Expected: FAIL — cannot resolve `../awesome/build.ts`.

- [ ] **Step 3: Write minimal implementation**

Create `src/awesome/build.ts`:

```ts
// src/awesome/build.ts
import { readFile, writeFile, readdir, mkdir, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import {
    loadRepoRecords, buildDataset, byDomain, byType, byLanguage, byTarget,
    topStarred, resourceListsByDomain, sorted,
    type Dataset, type AwesomeRepo, type NamedGroup,
} from "./data.ts"
import {
    BANNER, fileSlug, headingAnchor, listSection, entryLine, page,
} from "./render.ts"

const TOP_N = 200
const SITE_URL = "https://gh-ai.leap-forward.ca/"

function tocLine(label: string, link: string, count: number, indent = ""): string {
    return `${indent}- [${label}](${link}) — ${count}`
}

function renderReadme(ds: Dataset): string {
    const domains = byDomain(ds.tools)
    const types = byType(ds.tools)
    const total = ds.tools.length + ds.resourceLists.length

    const intro =
        `> Auto-generated catalog of ${total} AI / agent GitHub repos (≥10 stars), ` +
        `classified by domain, type, language, and target tool.\n` +
        `> Browse the live interactive version at ${SITE_URL}\n` +
        `> Regenerated by \`npm run build:awesome\` — do not edit by hand.`

    const byDomainToc = domains
        .map(g => tocLine(g.domain, `domains/${fileSlug(g.domain)}.md`, g.total))
        .join("\n")

    const bySubdomainToc = domains.map(g => {
        const file = `domains/${fileSlug(g.domain)}.md`
        if (g.domain === "Other") return `- **${g.domain}** → [${g.total}](${file})`
        const subs = g.subgroups
            .map(s => tocLine(s.subdomain, `${file}#${headingAnchor(s.subdomain)}`, s.repos.length, "  "))
            .join("\n")
        return `- **${g.domain}**\n${subs}`
    }).join("\n")

    const byTypeToc = types
        .map(t => tocLine(t.name, `types/${fileSlug(t.name)}.md`, t.repos.length))
        .join("\n")

    const body = [
        intro, "",
        "## Browse by Domain", "", byDomainToc, "",
        "## Browse by Subdomain", "", bySubdomainToc, "",
        "## Browse by Type", "", byTypeToc, "",
        "## More ways to browse", "",
        "- [By Language](by-language.md)",
        "- [By Target Tool](by-target.md)",
        `- [Top ${TOP_N} Most Starred](top-starred.md)`,
        "- [Resource Lists](resource-lists.md)",
        "",
    ].join("\n")

    return `${BANNER}\n\n# Awesome AI Repos\n\n${body}`
}

function renderDomainPage(g: ReturnType<typeof byDomain>[number]): string {
    let body: string
    if (g.domain === "Other") {
        const flat = sorted(g.subgroups.flatMap(s => s.repos))
        body = flat.map(r => entryLine(r, r.type)).join("\n") + "\n"
    } else {
        body = g.subgroups.map(s => listSection(s.subdomain, s.repos, r => r.type)).join("\n")
    }
    return page({ title: `${g.domain} (${g.total})`, body, backTo: "../README.md" })
}

function renderTypePage(t: NamedGroup): string {
    const body = t.repos.map(r => entryLine(r, r.domain)).join("\n") + "\n"
    return page({ title: `${t.name} (${t.repos.length})`, body, backTo: "../README.md" })
}

// Single-file page with an in-page TOC; TOC and headings share one `seen`
// map so anchors match GitHub's duplicate-suffixing in document order.
function renderSectionedPage(
    title: string, intro: string, groups: NamedGroup[],
    tagFn: (r: AwesomeRepo) => string, backTo: string,
): string {
    const seen = new Map<string, number>()
    const tocLines: string[] = []
    const sections: string[] = []
    for (const g of groups) {
        const anchor = headingAnchor(g.name, seen)
        tocLines.push(`- [${g.name}](#${anchor}) — ${g.repos.length}`)
        sections.push(listSection(g.name, g.repos, tagFn))
    }
    const body = `${tocLines.join("\n")}\n\n${sections.join("\n")}`
    return page({ title, intro, body, backTo })
}

export function buildAllPages(ds: Dataset): Map<string, string> {
    const files = new Map<string, string>()

    files.set("README.md", renderReadme(ds))

    for (const g of byDomain(ds.tools)) {
        files.set(`domains/${fileSlug(g.domain)}.md`, renderDomainPage(g))
    }
    for (const t of byType(ds.tools)) {
        files.set(`types/${fileSlug(t.name)}.md`, renderTypePage(t))
    }

    files.set("by-language.md", renderSectionedPage(
        "By Language", "Tools grouped by primary language.",
        byLanguage(ds.tools), r => r.domain, "README.md"))

    files.set("by-target.md", renderSectionedPage(
        "By Target Tool",
        "Partial index — only repos tagged with a target tool appear, and a repo "
        + "with multiple targets is listed under each. Counts are entry counts.",
        byTarget(ds.tools), r => r.domain, "README.md"))

    const top = topStarred(ds.tools, TOP_N)
    files.set("top-starred.md", page({
        title: `Top ${Math.min(TOP_N, top.length)} Most Starred`,
        body: top.map(r => entryLine(r, r.domain)).join("\n") + "\n",
        backTo: "README.md",
    }))

    files.set("resource-lists.md", renderSectionedPage(
        "Resource Lists",
        "Curated awesome-lists and other meta resources, grouped by domain.",
        resourceListsByDomain(ds.resourceLists), r => r.type, "README.md"))

    return files
}

async function cleanGeneratedDir(dir: string): Promise<void> {
    let entries: string[]
    try {
        entries = await readdir(dir)
    } catch {
        return
    }
    const mds = entries.filter(f => f.endsWith(".md"))
    for (const f of mds) {
        const content = await readFile(join(dir, f), "utf8")
        if (!content.startsWith(BANNER)) {
            throw new Error(`Refusing to clean ${dir}: ${f} lacks the generated banner`)
        }
    }
    for (const f of mds) await rm(join(dir, f))
}

async function writeOut(outDir: string, files: Map<string, string>): Promise<void> {
    await cleanGeneratedDir(join(outDir, "domains"))
    await cleanGeneratedDir(join(outDir, "types"))
    for (const [rel, content] of files) {
        const full = join(outDir, rel)
        await mkdir(dirname(full), { recursive: true })
        await writeFile(full, content, "utf8")
    }
}

function parseOut(argv: string[]): string {
    const i = argv.indexOf("--out")
    if (i !== -1 && argv[i + 1]) return argv[i + 1]
    return join(process.cwd(), "..", "awesome-ai-repos")
}

async function main(): Promise<void> {
    const outDir = parseOut(process.argv.slice(2))
    const csvPath = join(process.cwd(), "data", "github-repos.csv")
    const records = await loadRepoRecords(csvPath)
    const ds = buildDataset(records)
    const files = buildAllPages(ds)
    await writeOut(outDir, files)
    console.log(`Wrote ${files.size} files to ${outDir} ` +
        `(${ds.tools.length} tools, ${ds.resourceLists.length} resource lists).`)
}

// Run only when invoked directly (not when imported by tests).
if (process.argv[1] && process.argv[1].endsWith("build.ts")) {
    main().catch((err) => { console.error(err); process.exit(1) })
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-build`
Expected: PASS (6 assertions green).

- [ ] **Step 5: Commit**

```bash
git add src/awesome/build.ts src/tests/awesome-build.test.ts
git commit -m "feat(awesome): assemble README and all index pages"
```

---

## Task 7: wire up the npm script and generate for real

**Files:**
- Modify: `package.json`

- [ ] **Step 1: Add the script**

In `package.json`, inside `"scripts"`, add after the `"reclassify"` line:

```json
        "build:awesome": "tsx src/awesome/build.ts",
```

- [ ] **Step 2: Type-check and run the full test suite**

Run: `npm run typecheck && npm test`
Expected: typecheck clean; all tests (existing + 3 new awesome files) PASS.

- [ ] **Step 3: Generate into the published repo**

Run: `npm run build:awesome`
Expected: console line `Wrote N files to .../awesome-ai-repos (...)`. Confirm files exist:

Run: `ls /home/julien/Projects/awesome-ai-repos && ls /home/julien/Projects/awesome-ai-repos/domains | head`
Expected: `README.md`, `by-language.md`, `by-target.md`, `top-starred.md`, `resource-lists.md`, `domains/`, `types/`; domain files like `code.md`.

- [ ] **Step 4: Spot-check rendering**

Run: `head -40 /home/julien/Projects/awesome-ai-repos/README.md`
Expected: banner, `# Awesome AI Repos`, the three TOC sections with counts, "More ways to browse" links.

Manually verify in a markdown preview (or GitHub once pushed) that a "Browse by Subdomain" link with a `/`-containing subdomain (e.g. under Robotics → `RL/RLHF`, or Productivity → `Email/Calendar`) jumps to the right heading. This is the BLOCKER-2 fix in practice.

- [ ] **Step 5: Verify regeneration is byte-stable**

Run: `npm run build:awesome && git -C /home/julien/Projects/awesome-ai-repos status --porcelain | head`
Expected: after the first generate+commit, a second run leaves no diff (no timestamp churn). (If the awesome-ai-repos repo isn't committed yet, just run `build:awesome` twice and diff the output dir with `git -C ... diff` after an initial add.)

- [ ] **Step 6: Commit the script change**

```bash
git add package.json
git commit -m "chore(awesome): add build:awesome npm script"
```

---

## Self-Review Notes (addressed)

- **Spec coverage:** load/filter (T1), ordering (T2), all 6 groupings (T3), slug/anchor/escape/stars (T4), entry/section/page (T5), all 8 output files + cleanup + CLI (T6), npm script + real run + byte-stability check (T7).
- **BLOCKER-1/2:** `fileSlug` vs `headingAnchor` are separate, each tested; collision-free test over domains+types; GFM slash + duplicate-suffix tests.
- **BLOCKER-3:** `escapeText` applied to link text and descriptions; tested.
- **MAJOR-4/5/6:** by-target labeled partial + untargeted dropped (tested); Other domain flat (tested); empty language → Unknown last (tested).
- **MAJOR-7:** no hardcoded counts in output or assertions — tests check relationships/ordering only.
- **MAJOR-8:** total order stars→name→url, tested incl. non-mutation.
- **NIT-14:** no timestamp; T7 step 5 verifies byte-stability.

## Plan-review follow-ups (folded in)

- **MAJOR-1:** `loadRepoRecords` now has an I/O test (parses a temp CSV, skips header, preserves quoted commas) plus a short-row-drop test (T1).
- **MAJOR-2:** the Other-domain flat assertion checks no line *starts with* `## ` rather than a fragile substring (T6).
- **MINOR-3:** a uniqueness guard asserts `headingAnchor` produces collision-free anchors for every subdomain within each domain (T4).
- **MINOR-4:** `--out` and the CSV path resolve from `process.cwd()`; the generator is intended to be run via `npm run build:awesome` from the x-monitor repo root (documented assumption).
