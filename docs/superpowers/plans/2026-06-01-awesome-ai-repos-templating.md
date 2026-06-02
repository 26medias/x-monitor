# awesome-ai-repos Templating + Copy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the plain generator output into a copy-rich, polished GitHub catalog: a persuasive intro, an authored blurb for every domain/subdomain/type, emoji, shields.io badges, stat table, and collapsible lists — driven by pure-TS template functions plus an external `content.ts`, with the build still a deterministic zero-LLM transform.

**Architecture:** Add `src/awesome/content.ts` (typed prose, single source of all copy) and `src/awesome/templates.ts` (typed layout functions returning markdown). `build.ts` builds a per-page view-model from `data.ts` groupings + `content.ts` copy and renders it through `templates.ts`. Repo entry lines stay produced by the tested `entryLine()` in `render.ts`, so escaping never leaks into layout.

**Tech Stack:** TypeScript (ESM, `.ts` specifiers), `tsx`, `vitest`. 4-space indentation. No new dependency.

**Reference spec:** `docs/superpowers/specs/2026-06-01-awesome-ai-repos-templating-design.md`

**Note on `content.ts` values:** the *types*, the *structure*, and the *completeness test* are defined in this plan (Task 2). The actual prose VALUES (125 subdomain one-liners, 19+16 blurbs, pitch, page intros) are authored by the build workflow's parallel copy phase and must satisfy the Task-2 completeness test. Do not hand-write the prose in this plan.

---

## File Structure

- Modify: `src/awesome/render.ts` — `escapeText` also escapes `|` (table safety).
- Create: `src/awesome/content.ts` — typed copy: `SITE`, `DOMAIN_COPY`, `SUBDOMAIN_COPY`, `TYPE_COPY`, `PAGE_COPY`.
- Create: `src/awesome/templates.ts` — VM interfaces + layout helpers + page builders.
- Modify: `src/awesome/build.ts` — assemble VMs from data+content, render via templates.
- Create: `src/tests/awesome-content.test.ts` — bijection completeness test.
- Create: `src/tests/awesome-templates.test.ts` — helper + page-builder tests.
- Modify: `src/tests/awesome-render.test.ts` — add `|`-escaping case.
- Modify: `src/tests/awesome-build.test.ts` — updated smoke assertions.

---

## Task 1: render.ts — escape `|` for table safety

**Files:**
- Modify: `src/awesome/render.ts:32`
- Test: `src/tests/awesome-render.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/tests/awesome-render.test.ts` inside the existing `describe("escapeText", …)` block (add a new `it`):

```ts
    it("escapes the pipe character so descriptions are safe in GFM tables", () => {
        expect(escapeText("a | b")).toBe("a \\| b")
    })
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-render`
Expected: FAIL — receives `"a | b"` (pipe not escaped).

- [ ] **Step 3: Make the change**

In `src/awesome/render.ts`, change the escape character class in `escapeText` to include `|`:

```ts
export function escapeText(s: string): string {
    return s
        .replace(/\s+/g, " ")
        .trim()
        .replace(/([\\`*_\[\]|])/g, "\\$1")
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-render`
Expected: PASS (all escapeText cases green).

- [ ] **Step 5: Commit**

```bash
git add src/awesome/render.ts src/tests/awesome-render.test.ts
git commit -m "feat(awesome): escape pipe in escapeText for table safety"
```

---

## Task 2: content.ts — typed copy contract + bijection completeness test

**Files:**
- Create: `src/awesome/content.ts`
- Test: `src/tests/awesome-content.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/awesome-content.test.ts`:

```ts
// src/tests/awesome-content.test.ts
import { describe, it, expect } from "vitest"
import { DOMAINS, REPO_TYPES, SUBDOMAINS_BY_DOMAIN, type Domain } from "../schema.ts"
import { SITE, DOMAIN_COPY, SUBDOMAIN_COPY, TYPE_COPY, PAGE_COPY } from "../awesome/content.ts"

const nonEmpty = (s: string) => typeof s === "string" && s.trim().length > 0
// An emoji field must be present AND not contain word-like text — catches a blurb
// accidentally pasted into the emoji slot (emoji have no runs of 2+ letters).
const isEmoji = (s: string) => nonEmpty(s) && !/\p{L}{2,}/u.test(s)

describe("content completeness (bijection with schema)", () => {
    it("SITE has all sell copy", () => {
        for (const k of ["title", "tagline", "pitch", "footer"] as const) {
            expect(nonEmpty(SITE[k]), `SITE.${k}`).toBe(true)
        }
    })

    it("DOMAIN_COPY covers exactly the schema domains, with emoji + blurb", () => {
        expect(Object.keys(DOMAIN_COPY).sort()).toEqual([...DOMAINS].sort())
        for (const d of DOMAINS) {
            expect(isEmoji(DOMAIN_COPY[d].emoji), `${d}.emoji`).toBe(true)
            expect(nonEmpty(DOMAIN_COPY[d].blurb), `${d}.blurb`).toBe(true)
        }
    })

    it("SUBDOMAIN_COPY keys equal SUBDOMAINS_BY_DOMAIN exactly (no missing, no dead copy)", () => {
        expect(Object.keys(SUBDOMAIN_COPY).sort()).toEqual([...DOMAINS].sort())
        for (const d of DOMAINS) {
            const want = [...SUBDOMAINS_BY_DOMAIN[d as Domain]].sort()
            const got = Object.keys(SUBDOMAIN_COPY[d as Domain]).sort()
            expect(got, `subdomain keys for ${d}`).toEqual(want)
            for (const sub of want) {
                expect(nonEmpty(SUBDOMAIN_COPY[d as Domain][sub]), `${d}/${sub}`).toBe(true)
            }
        }
    })

    it("TYPE_COPY covers exactly the schema types, with emoji + blurb", () => {
        expect(Object.keys(TYPE_COPY).sort()).toEqual([...REPO_TYPES].sort())
        for (const t of REPO_TYPES) {
            expect(isEmoji(TYPE_COPY[t].emoji), `${t}.emoji`).toBe(true)
            expect(nonEmpty(TYPE_COPY[t].blurb), `${t}.blurb`).toBe(true)
        }
    })

    it("PAGE_COPY has all four index-page intros", () => {
        for (const k of ["byLanguage", "byTarget", "topStarred", "resourceLists"] as const) {
            expect(nonEmpty(PAGE_COPY[k].intro), `PAGE_COPY.${k}`).toBe(true)
        }
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-content`
Expected: FAIL — cannot resolve `../awesome/content.ts`.

- [ ] **Step 3: Write the typed skeleton**

Create `src/awesome/content.ts`. Define the types and export the consts. Populate enough to make the *types* compile; the test stays RED until the copy phase fills real values. Use the structure below verbatim (the copy phase replaces the placeholder strings — never the keys).

```ts
// src/awesome/content.ts
// Single source of all authored prose. Edited by humans / the copy workflow phase.
// Keys are driven by schema.ts; the bijection test in awesome-content.test.ts enforces coverage.
import { DOMAINS, REPO_TYPES, SUBDOMAINS_BY_DOMAIN, type Domain, type RepoType } from "../schema.ts"

export interface CategoryCopy { emoji: string; blurb: string }
export interface PageIntro { title?: string; intro: string }

export const SITE: { title: string; tagline: string; pitch: string; footer: string } = {
    title: "",
    tagline: "",
    pitch: "",
    footer: "",
}

export const DOMAIN_COPY: Record<Domain, CategoryCopy> = Object.fromEntries(
    DOMAINS.map(d => [d, { emoji: "", blurb: "" }]),
) as Record<Domain, CategoryCopy>

export const SUBDOMAIN_COPY: Record<Domain, Record<string, string>> = Object.fromEntries(
    DOMAINS.map(d => [d, Object.fromEntries(SUBDOMAINS_BY_DOMAIN[d as Domain].map(s => [s, ""]))]),
) as Record<Domain, Record<string, string>>

export const TYPE_COPY: Record<RepoType, CategoryCopy> = Object.fromEntries(
    REPO_TYPES.map(t => [t, { emoji: "", blurb: "" }]),
) as Record<RepoType, CategoryCopy>

export const PAGE_COPY: Record<"byLanguage" | "byTarget" | "topStarred" | "resourceLists", PageIntro> = {
    byLanguage: { intro: "" },
    byTarget: { intro: "" },
    topStarred: { intro: "" },
    resourceLists: { intro: "" },
}
```

- [ ] **Step 4: Run test to verify it still fails (red, as intended)**

Run: `npm test -- awesome-content`
Expected: FAIL — keys are complete (so the `.toEqual` key checks pass) but `isEmoji`/`nonEmpty` checks fail because values are `""`. This confirms the contract compiles and the completeness guard works. **The copy-authoring workflow phase fills the values and turns this green** — do not fake values to pass it here.

> **EXECUTOR INSTRUCTION (Tasks 2–6):** `awesome-content.test.ts` is RED ON PURPOSE from here until the copy-authoring phase populates `content.ts`. Verify each of Tasks 3–6 with its **task-scoped** spec only (`npm test -- awesome-templates`, `npm test -- awesome-build`). Do **not** run the full `npm test` as a task gate before Task 7, and do **not** invent emoji/blurb/intro values to silence the red test. Task 7 is the first and only full-suite gate, and it runs only after copy is filled.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/content.ts src/tests/awesome-content.test.ts
git commit -m "feat(awesome): content.ts copy contract + bijection completeness test"
```

---

## Task 3: templates.ts — GFM structural helpers

**Files:**
- Create: `src/awesome/templates.ts`
- Test: `src/tests/awesome-templates.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/tests/awesome-templates.test.ts`:

```ts
// src/tests/awesome-templates.test.ts
import { describe, it, expect } from "vitest"
import {
    banner, backLink, badge, badges, table, detailsBlock, repoList,
} from "../awesome/templates.ts"
import { BANNER } from "../awesome/render.ts"

describe("banner / backLink", () => {
    it("banner is the shared generated marker", () => {
        expect(banner()).toBe(BANNER)
    })
    it("backLink points to the given target", () => {
        expect(backLink("../README.md")).toBe("[↑ Back to index](../README.md)")
    })
})

describe("badge / badges", () => {
    it("builds a shields.io static badge, url-encoding label and message", () => {
        expect(badge({ label: "repos", message: "3,475", color: "blue" }))
            .toBe("![repos](https://img.shields.io/badge/repos-3%2C475-blue)")
    })
    it("wraps in a link when given one", () => {
        expect(badge({ label: "site", message: "live", color: "green", link: "https://x.io/" }))
            .toBe("[![site](https://img.shields.io/badge/site-live-green)](https://x.io/)")
    })
    it("joins a badge row on one line", () => {
        const row = badges([
            { label: "a", message: "1", color: "blue" },
            { label: "b", message: "2", color: "blue" },
        ])
        expect(row.split("\n").length).toBe(1)
        expect(row).toContain("![a]")
        expect(row).toContain("![b]")
    })
})

describe("table", () => {
    it("emits a GFM table with a separator row (no surrounding newlines; joinBlocks spaces it)", () => {
        const out = table(["Metric", "Value"], [["Repos", "3,475"], ["Domains", "19"]])
        expect(out).toBe("| Metric | Value |\n| --- | --- |\n| Repos | 3,475 |\n| Domains | 19 |")
    })
})

describe("detailsBlock", () => {
    it("has a blank line after </summary> and before </details> so inner markdown renders", () => {
        const out = detailsBlock("Show 2 repos", "- a\n- b")
        expect(out).toBe("<details>\n<summary>Show 2 repos</summary>\n\n- a\n- b\n\n</details>")
    })
})

describe("repoList", () => {
    it("renders entries inline when not collapsing", () => {
        expect(repoList(["- a", "- b"], false, "Show 2")).toBe("- a\n- b")
    })
    it("wraps entries in a details block when collapsing", () => {
        expect(repoList(["- a", "- b"], true, "Show 2"))
            .toBe("<details>\n<summary>Show 2</summary>\n\n- a\n- b\n\n</details>")
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-templates`
Expected: FAIL — cannot resolve `../awesome/templates.ts`.

- [ ] **Step 3: Write the helpers**

Create `src/awesome/templates.ts`:

```ts
// src/awesome/templates.ts
// Pure layout functions returning markdown strings. No I/O, no data access.
import { BANNER } from "./render.ts"

export function banner(): string {
    return BANNER
}

export function backLink(to: string): string {
    return `[↑ Back to index](${to})`
}

export interface BadgeSpec { label: string; message: string; color: string; link?: string }

function badgeSegment(s: string): string {
    // shields.io: "-" and "_" and spaces are structural; percent-encode them. Use encodeURIComponent
    // then also encode the "-" that encodeURIComponent leaves alone.
    return encodeURIComponent(s).replace(/-/g, "%2D")
}

export function badge(b: BadgeSpec): string {
    const url = `https://img.shields.io/badge/${badgeSegment(b.label)}-${badgeSegment(b.message)}-${b.color}`
    const img = `![${b.label}](${url})`
    return b.link ? `[${img}](${b.link})` : img
}

export function badges(specs: BadgeSpec[]): string {
    return specs.map(badge).join(" ")
}

export function table(header: string[], rows: string[][]): string {
    const head = `| ${header.join(" | ")} |`
    const sep = `| ${header.map(() => "---").join(" | ")} |`
    const body = rows.map(r => `| ${r.join(" | ")} |`).join("\n")
    return `${head}\n${sep}\n${body}`
}

export function detailsBlock(summary: string, inner: string): string {
    return `<details>\n<summary>${summary}</summary>\n\n${inner}\n\n</details>`
}

export function repoList(entries: string[], collapse: boolean, summary: string): string {
    const inner = entries.join("\n")
    return collapse ? detailsBlock(summary, inner) : inner
}
```

Note on `badge`: the test expects `3,475` → `3%2C475` (comma encoded) and a hyphen-free message would stay literal; `encodeURIComponent` encodes `,` to `%2C` and leaves `-` which we then encode to `%2D`. Verify the exact expected string in the test matches.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-templates`
Expected: PASS (5 describe blocks green).

- [ ] **Step 5: Commit**

```bash
git add src/awesome/templates.ts src/tests/awesome-templates.test.ts
git commit -m "feat(awesome): templates.ts GFM structural helpers"
```

---

## Task 4: templates.ts — view-models + page builders

**Files:**
- Modify: `src/awesome/templates.ts`
- Test: `src/tests/awesome-templates.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/tests/awesome-templates.test.ts`:

```ts
import { domainPage, typePage, sectionedPage, topStarredPage, type DomainPageVM } from "../awesome/templates.ts"
import { headingAnchor } from "../awesome/render.ts"

const domainVM: DomainPageVM = {
    name: "Code", emoji: "💻", blurb: "Ship faster with coding agents.", total: 3, flat: false,
    backTo: "../README.md",
    flatEntries: [],
    subgroups: [
        { heading: "Generation", oneLiner: "Turn prompts into working code.", entries: ["- a", "- b"], collapse: false },
        { heading: "RL/RLHF", oneLiner: "Teach models to code from feedback.",
          entries: Array.from({ length: 12 }, (_, i) => `- repo-${i}`), collapse: true },
    ],
}

describe("domainPage", () => {
    const out = domainPage(domainVM)
    it("starts with banner and an emoji domain heading", () => {
        expect(out.startsWith("<!-- generated")).toBe(true)
        expect(out).toContain("# 💻 Code (3)")
    })
    it("includes the domain blurb and back link", () => {
        expect(out).toContain("Ship faster with coding agents.")
        expect(out).toContain("[↑ Back to index](../README.md)")
    })
    it("renders subdomain headings PLAIN (no emoji) so anchors stay stable", () => {
        const lines = out.split("\n")
        expect(lines).toContain("## Generation")
        expect(lines).toContain("## RL/RLHF")
        // the README would deep-link to exactly these anchors:
        expect(headingAnchor("RL/RLHF")).toBe("rlrlhf")
    })
    it("shows the subdomain one-liner", () => {
        expect(out).toContain("Turn prompts into working code.")
    })
    it("collapses the long subdomain list but leaves the short one inline", () => {
        expect(out).toContain("<summary>Show 12 repos</summary>")   // collapsed section
        expect(out).toContain("- a\n- b")                            // inline section
    })
})

describe("typePage", () => {
    it("renders emoji type heading, blurb, and entries", () => {
        const out = typePage({ name: "Library", emoji: "📦", blurb: "Drop-in building blocks.", count: 2,
            entries: ["- x", "- y"], backTo: "../README.md" })
        expect(out).toContain("# 📦 Library (2)")
        expect(out).toContain("Drop-in building blocks.")
        expect(out).toContain("- x\n- y")
    })
})

describe("sectionedPage", () => {
    it("emits an in-page TOC whose anchors match the headings in document order", () => {
        const out = sectionedPage({
            title: "By Language", intro: "Grouped by language.", backTo: "README.md",
            sections: [
                { heading: "C++", anchor: "c", entries: ["- p"], collapse: false },
                { heading: "C", anchor: "c-1", entries: ["- q"], collapse: false },
            ],
        })
        expect(out).toContain("- [C++](#c) <kbd>1</kbd>")
        expect(out).toContain("- [C](#c-1) <kbd>1</kbd>")
        expect(out).toContain("## C++")
        expect(out).toContain("## C")
    })
})

describe("topStarredPage", () => {
    it("renders intro + a flat entry list", () => {
        const out = topStarredPage({ title: "Top 2 Most Starred", intro: "The heavy hitters.",
            entries: ["- one", "- two"], backTo: "README.md" })
        expect(out).toContain("# Top 2 Most Starred")
        expect(out).toContain("The heavy hitters.")
        expect(out).toContain("- one\n- two")
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-templates`
Expected: FAIL — `domainPage`/`typePage`/`sectionedPage`/`topStarredPage` and `DomainPageVM` not exported.

- [ ] **Step 3: Write the view-models and page builders**

Append to `src/awesome/templates.ts`:

```ts
const COLLAPSE_SUMMARY = (n: number) => `Show ${n} repos`

export interface SubdomainVM {
    heading: string       // plain subdomain name (anchor target) — never emoji-prefixed
    oneLiner: string
    entries: string[]     // pre-rendered, escaped entry lines
    collapse: boolean
}

export interface DomainPageVM {
    name: string
    emoji: string
    blurb: string
    total: number
    flat: boolean
    flatEntries: string[] // used when flat (e.g. the "Other" domain)
    subgroups: SubdomainVM[]
    backTo: string
}

export interface TypePageVM {
    name: string; emoji: string; blurb: string; count: number; entries: string[]; backTo: string
}

export interface SectionVM { heading: string; anchor: string; entries: string[]; collapse: boolean }
export interface SectionedPageVM { title: string; intro: string; sections: SectionVM[]; backTo: string }
export interface TopStarredPageVM { title: string; intro: string; entries: string[]; backTo: string }

function joinBlocks(blocks: string[]): string {
    const out = blocks.filter(b => b.length > 0).join("\n\n")
    return out.endsWith("\n") ? out : out + "\n"
}

export function domainPage(vm: DomainPageVM): string {
    const head = [banner(), `# ${vm.emoji} ${vm.name} (${vm.total})`, vm.blurb, backLink(vm.backTo)]
    if (vm.flat) {
        return joinBlocks([...head, vm.flatEntries.join("\n")])
    }
    const sections = vm.subgroups.map(s =>
        `## ${s.heading}\n\n${s.oneLiner}\n\n${repoList(s.entries, s.collapse, COLLAPSE_SUMMARY(s.entries.length))}`)
    return joinBlocks([...head, ...sections])
}

export function typePage(vm: TypePageVM): string {
    return joinBlocks([
        banner(), `# ${vm.emoji} ${vm.name} (${vm.count})`, vm.blurb, backLink(vm.backTo),
        vm.entries.join("\n"),
    ])
}

export function sectionedPage(vm: SectionedPageVM): string {
    const toc = vm.sections.map(s => `- [${s.heading}](#${s.anchor}) <kbd>${s.entries.length}</kbd>`).join("\n")
    const sections = vm.sections.map(s =>
        `## ${s.heading}\n\n${repoList(s.entries, s.collapse, COLLAPSE_SUMMARY(s.entries.length))}`)
    return joinBlocks([banner(), `# ${vm.title}`, vm.intro, backLink(vm.backTo), toc, ...sections])
}

export function topStarredPage(vm: TopStarredPageVM): string {
    return joinBlocks([banner(), `# ${vm.title}`, vm.intro, backLink(vm.backTo), vm.entries.join("\n")])
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-templates`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/templates.ts src/tests/awesome-templates.test.ts
git commit -m "feat(awesome): page-builder templates with VMs"
```

---

## Task 5: templates.ts — README builder

**Files:**
- Modify: `src/awesome/templates.ts`
- Test: `src/tests/awesome-templates.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/tests/awesome-templates.test.ts`:

```ts
import { readmePage, type ReadmePageVM } from "../awesome/templates.ts"

const readmeVM: ReadmePageVM = {
    title: "Awesome AI Repos",
    tagline: "The best of AI, curated.",
    pitch: "We tracked 4k+ repos so you don't have to.",
    footer: "Generated automatically. Browse the live site.",
    badges: [{ label: "repos", message: "3475", color: "blue" }],
    statHeader: ["Metric", "Value"],
    statRows: [["Repos", "3,475"], ["Domains", "19"]],
    byDomain: [{ emoji: "💻", label: "Code", link: "domains/code.md", count: 664 }],
    byType: [{ emoji: "📦", label: "Library", link: "types/library.md", count: 433 }],
    bySubdomain: [
        { domain: "Code", subs: [{ label: "Generation", link: "domains/code.md#generation", count: 59 }] },
        { domain: "Other", flatLink: "domains/other.md", flatCount: 124 },
    ],
}

describe("readmePage", () => {
    const out = readmePage(readmeVM)
    it("leads with banner, H1 title, tagline, badges, pitch", () => {
        expect(out.startsWith("<!-- generated")).toBe(true)
        expect(out).toContain("# Awesome AI Repos")
        expect(out).toContain("The best of AI, curated.")
        expect(out).toContain("![repos]")
        expect(out).toContain("We tracked 4k+ repos so you don't have to.")
    })
    it("includes a stat table", () => {
        expect(out).toContain("| Metric | Value |")
        expect(out).toContain("| Repos | 3,475 |")
    })
    it("renders the three TOCs: domains and types with emoji, subdomains deep-linked", () => {
        expect(out).toContain("- 💻 [Code](domains/code.md) <kbd>664</kbd>")
        expect(out).toContain("- 📦 [Library](types/library.md) <kbd>433</kbd>")
        expect(out).toContain("  - [Generation](domains/code.md#generation) <kbd>59</kbd>")
        expect(out).toContain("- **Other** → [124](domains/other.md)")
    })
    it("includes the More-ways links and the footer", () => {
        expect(out).toContain("[By Language](by-language.md)")
        expect(out).toContain("[Resource Lists](resource-lists.md)")
        expect(out).toContain("Generated automatically. Browse the live site.")
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-templates`
Expected: FAIL — `readmePage`/`ReadmePageVM` not exported.

- [ ] **Step 3: Write the README builder**

Append to `src/awesome/templates.ts`:

```ts
export interface TocItem { emoji?: string; label: string; link: string; count: number }
export interface SubdomainTocGroup {
    domain: string
    flatLink?: string          // set for flat domains (e.g. "Other") instead of subs
    flatCount?: number
    subs?: TocItem[]
}
export interface ReadmePageVM {
    title: string
    tagline: string
    pitch: string
    footer: string
    badges: BadgeSpec[]
    statHeader: string[]
    statRows: string[][]
    byDomain: TocItem[]
    byType: TocItem[]
    bySubdomain: SubdomainTocGroup[]
}

function tocItem(i: TocItem): string {
    const icon = i.emoji ? `${i.emoji} ` : ""
    return `- ${icon}[${i.label}](${i.link}) <kbd>${i.count}</kbd>`
}

function subdomainToc(groups: SubdomainTocGroup[]): string {
    return groups.map(g => {
        if (g.flatLink) return `- **${g.domain}** → [${g.flatCount}](${g.flatLink})`
        const subs = (g.subs ?? []).map(s => `  ${tocItem(s)}`).join("\n")
        return `- **${g.domain}**\n${subs}`
    }).join("\n")
}

export function readmePage(vm: ReadmePageVM): string {
    return joinBlocks([
        banner(),
        `# ${vm.title}`,
        `> ${vm.tagline}`,
        badges(vm.badges),
        vm.pitch,
        "## At a glance",
        table(vm.statHeader, vm.statRows),
        "## Browse by Domain",
        vm.byDomain.map(tocItem).join("\n"),
        "## Browse by Subdomain",
        subdomainToc(vm.bySubdomain),
        "## Browse by Type",
        vm.byType.map(tocItem).join("\n"),
        "## More ways to browse",
        [
            "- [By Language](by-language.md)",
            "- [By Target Tool](by-target.md)",
            // "Top 200" assumes ≥ TOP_N (200) tools; the dataset has ~3,200, so this is safe.
            // If tools ever drop below 200, the top-starred page H1 ("Top N") would differ from this label.
            "- [Top 200 Most Starred](top-starred.md)",
            "- [Resource Lists](resource-lists.md)",
        ].join("\n"),
        vm.footer,
    ])
}
```

Note: `"## At a glance"` and `table(...)` are separate blocks; `joinBlocks` puts a blank line between them (the GFM blank-line-before-table requirement). `table()` itself carries no surrounding newlines.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- awesome-templates`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/awesome/templates.ts src/tests/awesome-templates.test.ts
git commit -m "feat(awesome): README page builder with badges, stats, emoji TOCs"
```

---

## Task 6: build.ts — assemble VMs from data + content

**Files:**
- Modify: `src/awesome/build.ts`
- Test: `src/tests/awesome-build.test.ts`

- [ ] **Step 1: Update the smoke test**

Replace the body of `src/tests/awesome-build.test.ts` with the version below. It keeps the structural assertions and adds copy/look assertions. Note `buildAllPages` now needs copy, so the test stubs `content.ts` indirectly — instead we rely on the real `content.ts` once the copy phase has filled it; for a deterministic unit test we pass an explicit content object. To support that, `buildAllPages(ds, content?)` accepts an optional content override (defaulting to the real module).

```ts
// src/tests/awesome-build.test.ts
import { describe, it, expect } from "vitest"
import { buildAllPages } from "../awesome/build.ts"
import type { Dataset, AwesomeRepo } from "../awesome/data.ts"
import { BANNER } from "../awesome/render.ts"
import { DOMAINS, REPO_TYPES, SUBDOMAINS_BY_DOMAIN, type Domain, type RepoType } from "../schema.ts"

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

// Deterministic stub content (full key coverage) so the smoke test doesn't depend on authored prose.
const content = {
    SITE: { title: "Awesome AI Repos", tagline: "T", pitch: "PITCH", footer: "FOOT" },
    DOMAIN_COPY: Object.fromEntries(DOMAINS.map(d => [d, { emoji: "✨", blurb: `blurb-${d}` }])) as any,
    SUBDOMAIN_COPY: Object.fromEntries(DOMAINS.map(d =>
        [d, Object.fromEntries(SUBDOMAINS_BY_DOMAIN[d as Domain].map(s => [s, `one-${s}`]))])) as any,
    TYPE_COPY: Object.fromEntries(REPO_TYPES.map(t => [t, { emoji: "🔧", blurb: `blurb-${t}` }])) as any,
    PAGE_COPY: {
        byLanguage: { intro: "LANG" }, byTarget: { intro: "TGT" },
        topStarred: { intro: "TOP" }, resourceLists: { intro: "RES" },
    },
}

describe("buildAllPages", () => {
    const files = buildAllPages(dataset, content)

    it("produces the expected file set", () => {
        const paths = [...files.keys()]
        for (const p of ["README.md", "domains/code.md", "domains/other.md", "types/library.md",
            "by-language.md", "by-target.md", "top-starred.md", "resource-lists.md"]) {
            expect(paths, `missing ${p}`).toContain(p)
        }
    })

    it("every generated file starts with the banner", () => {
        for (const [path, c] of files) expect(c.startsWith(BANNER), `${path}`).toBe(true)
    })

    it("README carries pitch, badges, stat table, and slash-subdomain deep-link", () => {
        const r = files.get("README.md")!
        expect(r).toContain("PITCH")
        expect(r).toContain("![")                          // a badge
        expect(r).toContain("| ")                          // a table row
        expect(r).toContain("(domains/code.md)")
        expect(r).toContain("domains/code.md#generation")
    })

    it("domain page has emoji H1 but plain subdomain headings", () => {
        const code = files.get("domains/code.md")!
        expect(code).toContain("# ✨ Code")
        expect(code.split("\n")).toContain("## Generation")  // no emoji on subdomain heading
    })

    it("the Other domain page is flat (no ## heading)", () => {
        expect(files.get("domains/other.md")!.split("\n").some(l => l.startsWith("## "))).toBe(false)
    })

    it("resource lists stay segregated; by-target excludes untargeted repos", () => {
        expect(files.get("domains/code.md")!).not.toContain("awesome-x")
        expect(files.get("resource-lists.md")!).toContain("awesome-x")
        expect(files.get("by-target.md")!).not.toContain("gamma")
    })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- awesome-build`
Expected: FAIL — `buildAllPages` does not accept a content argument / new copy assertions unmet.

- [ ] **Step 3: Rewrite build.ts**

Replace `src/awesome/build.ts` with:

```ts
// src/awesome/build.ts
import { readFile, writeFile, readdir, mkdir, rm } from "node:fs/promises"
import { join, dirname } from "node:path"
import {
    loadRepoRecords, buildDataset, byDomain, byType, byLanguage, byTarget,
    topStarred, resourceListsByDomain, sorted,
    type Dataset, type AwesomeRepo, type NamedGroup, type DomainGroup,
} from "./data.ts"
import { BANNER, fileSlug, headingAnchor, entryLine } from "./render.ts"
import {
    domainPage, typePage, sectionedPage, topStarredPage, readmePage,
    type SubdomainVM, type SectionVM, type TocItem, type SubdomainTocGroup, type BadgeSpec,
} from "./templates.ts"
import * as realContent from "./content.ts"
import type { Domain, RepoType } from "../schema.ts"

const TOP_N = 200
const COLLAPSE_THRESHOLD = 10
const SITE_URL = "https://gh-ai.leap-forward.ca/"

type Content = {
    SITE: typeof realContent.SITE
    DOMAIN_COPY: typeof realContent.DOMAIN_COPY
    SUBDOMAIN_COPY: typeof realContent.SUBDOMAIN_COPY
    TYPE_COPY: typeof realContent.TYPE_COPY
    PAGE_COPY: typeof realContent.PAGE_COPY
}

const fmt = (n: number) => n.toLocaleString("en-US")

function domainVM(g: DomainGroup, c: Content) {
    const copy = c.DOMAIN_COPY[g.domain as Domain]
    if (g.domain === "Other") {
        const flat = sorted(g.subgroups.flatMap(s => s.repos))
        return {
            name: g.domain, emoji: copy.emoji, blurb: copy.blurb, total: g.total,
            flat: true, flatEntries: flat.map(r => entryLine(r, r.type)), subgroups: [],
            backTo: "../README.md",
        }
    }
    const subgroups: SubdomainVM[] = g.subgroups.map(s => ({
        heading: s.subdomain,
        oneLiner: c.SUBDOMAIN_COPY[g.domain as Domain][s.subdomain] ?? "",
        entries: s.repos.map(r => entryLine(r, r.type)),
        collapse: s.repos.length > COLLAPSE_THRESHOLD,
    }))
    return {
        name: g.domain, emoji: copy.emoji, blurb: copy.blurb, total: g.total,
        flat: false, flatEntries: [], subgroups, backTo: "../README.md",
    }
}

function sectionedVM(title: string, intro: string, groups: NamedGroup[], tagFn: (r: AwesomeRepo) => string) {
    const seen = new Map<string, number>()
    const sections: SectionVM[] = groups.map(g => ({
        heading: g.name,
        anchor: headingAnchor(g.name, seen),
        entries: g.repos.map(r => entryLine(r, tagFn(r))),
        collapse: g.repos.length > COLLAPSE_THRESHOLD,
    }))
    return { title, intro, sections, backTo: "README.md" }
}

function readmeVM(ds: Dataset, c: Content) {
    const domains = byDomain(ds.tools)
    const types = byType(ds.tools)
    const totalRepos = ds.tools.length + ds.resourceLists.length
    const totalStars = ds.tools.reduce((a, r) => a + r.stars, 0)
    const langs = byLanguage(ds.tools).length

    const badges: BadgeSpec[] = [
        { label: "repos", message: String(totalRepos), color: "blue", link: SITE_URL },
        { label: "stars tracked", message: fmt(totalStars), color: "yellow" },
        { label: "domains", message: String(domains.length), color: "green" },
        { label: "live site", message: "explore", color: "ff4088", link: SITE_URL },
    ]
    const statHeader = ["Metric", "Count"]
    const statRows = [
        ["Repositories", fmt(totalRepos)],
        ["Stars tracked", fmt(totalStars)],
        ["Domains", String(domains.length)],
        ["Types", String(types.length)],
        ["Languages", String(langs)],
    ]
    const byDomainToc: TocItem[] = domains.map(g => ({
        emoji: c.DOMAIN_COPY[g.domain as Domain].emoji, label: g.domain,
        link: `domains/${fileSlug(g.domain)}.md`, count: g.total,
    }))
    const byTypeToc: TocItem[] = types.map(t => ({
        emoji: c.TYPE_COPY[t.name as RepoType].emoji, label: t.name,
        link: `types/${fileSlug(t.name)}.md`, count: t.repos.length,
    }))
    const bySubdomain: SubdomainTocGroup[] = domains.map(g => {
        const file = `domains/${fileSlug(g.domain)}.md`
        if (g.domain === "Other") return { domain: g.domain, flatLink: file, flatCount: g.total }
        return {
            domain: g.domain,
            subs: g.subgroups.map(s => ({
                label: s.subdomain, link: `${file}#${headingAnchor(s.subdomain)}`, count: s.repos.length,
            })),
        }
    })
    return {
        title: c.SITE.title, tagline: c.SITE.tagline, pitch: c.SITE.pitch, footer: c.SITE.footer,
        badges, statHeader, statRows, byDomain: byDomainToc, byType: byTypeToc, bySubdomain,
    }
}

export function buildAllPages(ds: Dataset, content: Content = realContent): Map<string, string> {
    const files = new Map<string, string>()
    files.set("README.md", readmePage(readmeVM(ds, content)))

    for (const g of byDomain(ds.tools)) {
        files.set(`domains/${fileSlug(g.domain)}.md`, domainPage(domainVM(g, content)))
    }
    for (const t of byType(ds.tools)) {
        const copy = content.TYPE_COPY[t.name as RepoType]
        files.set(`types/${fileSlug(t.name)}.md`, typePage({
            name: t.name, emoji: copy.emoji, blurb: copy.blurb, count: t.repos.length,
            entries: t.repos.map(r => entryLine(r, r.domain)), backTo: "../README.md",
        }))
    }

    files.set("by-language.md", sectionedPage(
        sectionedVM("By Language", content.PAGE_COPY.byLanguage.intro, byLanguage(ds.tools), r => r.domain)))
    files.set("by-target.md", sectionedPage(
        sectionedVM("By Target Tool", content.PAGE_COPY.byTarget.intro, byTarget(ds.tools), r => r.domain)))

    const top = topStarred(ds.tools, TOP_N)
    files.set("top-starred.md", topStarredPage({
        title: `Top ${Math.min(TOP_N, top.length)} Most Starred`,
        intro: content.PAGE_COPY.topStarred.intro,
        entries: top.map(r => entryLine(r, r.domain)), backTo: "README.md",
    }))

    files.set("resource-lists.md", sectionedPage(
        sectionedVM("Resource Lists", content.PAGE_COPY.resourceLists.intro,
            resourceListsByDomain(ds.resourceLists), r => r.type)))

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
        const c = await readFile(join(dir, f), "utf8")
        if (!c.startsWith(BANNER)) throw new Error(`Refusing to clean ${dir}: ${f} lacks the generated banner`)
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
git commit -m "feat(awesome): build view-models from data+content, render via templates"
```

---

## Task 7: full verification + real generation

**Files:** none (verification only). **Precondition:** the copy-authoring workflow phase has populated `content.ts` and `npm test -- awesome-content` is green.

- [ ] **Step 1: Type-check and run the full suite**

Run: `npm run typecheck && npm test`
Expected: typecheck clean; ALL tests pass, including `awesome-content` (proves copy is complete).

- [ ] **Step 2: Generate into the published repo**

Run: `npm run build:awesome`
Expected: `Wrote N files to .../awesome-ai-repos (...)`.

- [ ] **Step 3: Spot-check the look**

Run: `sed -n '1,30p' /home/julien/Projects/awesome-ai-repos/README.md`
Expected: banner, `# <title>`, tagline blockquote, a badge row (`![…]`), the pitch, an "## At a glance" table, then the TOCs with emoji on domains/types.

Run: `grep -c "<details>" /home/julien/Projects/awesome-ai-repos/domains/code.md`
Expected: ≥ 1 (long subdomain lists collapsed).

Run: `grep -m1 "domains/code.md#" /home/julien/Projects/awesome-ai-repos/README.md`
Expected: a subdomain deep-link; confirm a slash subdomain like `#rlrlhf` resolves to a `## RL/RLHF` heading in `domains/training.md`/`domains/code.md`.

- [ ] **Step 4: Verify byte-stability**

Run: `npm run build:awesome` (second time), then check no diff:
`find /home/julien/Projects/awesome-ai-repos -name '*.md' | sort | xargs sha256sum > /tmp/h1 && npm run build:awesome >/dev/null && find /home/julien/Projects/awesome-ai-repos -name '*.md' | sort | xargs sha256sum > /tmp/h2 && diff /tmp/h1 /tmp/h2 && echo BYTE-STABLE`
Expected: `BYTE-STABLE` (no diff).

- [ ] **Step 5: Commit (nothing to commit if all prior tasks committed)**

Run: `git status --short`
Expected: clean (the generated output lives in the separate `awesome-ai-repos` repo, intentionally not committed here).

---

## Self-Review Notes (addressed)

- **Spec coverage:** `|`-escape (T1); content contract + bijection completeness (T2); GFM helpers — badges/table/details (T3); page builders incl. collapse + plain subdomain headings (T4); README with badges/stats/emoji TOCs (T5); build VM assembly wiring data+content + content-override seam for tests (T6); typecheck/suite/generate/byte-stability (T7).
- **Anchor safety:** emoji only on domain/type H1 + TOC (link to files); subdomain headings plain; T4 asserts `## RL/RLHF` plain and `headingAnchor("RL/RLHF")==="rlrlhf"`; README deep-links built from the same `headingAnchor`.
- **Determinism:** no timestamps; totals/counts computed; byte-stability verified (T7 S4).
- **Tests don't depend on authored prose:** T6 passes an explicit `content` stub; only T7 uses the real (populated) `content.ts`.
- **Type consistency:** `buildAllPages(ds, content?)`, VM interface names (`DomainPageVM`, `SubdomainVM`, `SectionVM`, `SectionedPageVM`, `TopStarredPageVM`, `ReadmePageVM`, `TocItem`, `SubdomainTocGroup`, `BadgeSpec`) used identically across templates.ts, build.ts, and tests.

## Plan-review follow-ups (folded in)

- **M1 (executor instruction):** added an explicit "RED ON PURPOSE / run scoped specs / Task 7 is the only full-suite gate" instruction after Task 2 Step 4. The build workflow is ordered to fill `content.ts` (copy phase) before the templates/build tasks run, so the red window is contained.
- **Open-Q2 (emoji shape):** Task 2 completeness test now uses `isEmoji()` (rejects word-like text in an emoji slot), not just `nonEmpty`.
- **M2 (Top 200 label):** accepted as latent (dataset ≫ 200 tools) with an inline comment in `readmePage`.
- **N1 (subdomain-anchor uniqueness):** already covered by the existing `awesome-render.test.ts` guard ("yields unique anchors for every subdomain within each domain") from iteration 1 — no change needed.
- **M3 (silent short-row drop in `loadRepoRecords`):** out of scope for this plan; noted for a follow-up `console.warn` now that counts are user-facing.

## Post-implementation refinements (user feedback)

Applied after the build verified green; code in `templates.ts`/`build.ts` is the source of truth.
- **Count pills:** TOC counts render as `<kbd>${count}</kbd>` (GitHub key-cap pill) instead of `— ${count}`, in `tocItem()` and the `sectionedPage` in-page TOC.
- **Introduce every link:** `TocItem` gained an optional `desc`; `tocItem()` appends ` — ${desc}`. `readmeVM` populates it for all three README TOCs — domains and types use `firstSentence(blurb)` (a tight inline tagline), subdomains use the full `SUBDOMAIN_COPY` one-liner. No new copy authored; reuses `content.ts`. Tests in `awesome-templates.test.ts` and `awesome-build.test.ts` cover it.

## Copy-authoring (workflow phase, between Task 2 and Task 6)

Not a code task. The workflow fans out copy authoring with these rules:
- Agents receive **schema-derived key lists** and fill VALUES only; they never invent or rename keys. Each domain agent gets its exact `SUBDOMAINS_BY_DOMAIN[domain]` list.
- Output is structured JSON per agent: domains → `{emoji, blurb, subdomains: {<schema sub>: oneLiner}}`; types → `{<type>: {emoji, blurb}}`; site → `{title, tagline, pitch, footer}`; pages → the four intros.
- A **voice-normalization pass** unifies the hype voice and length bounds across all blurbs.
- An **assembly** step writes the values into `content.ts`'s existing literals (keys unchanged), after which `npm test -- awesome-content` must be green before Task 7.
