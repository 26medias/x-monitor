// src/tests/awesome-build.test.ts
import { describe, it, expect } from "vitest"
import { buildAllPages, assertPublishable } from "../awesome/build.ts"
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
    SITE: { title: "Awesome AI Repos", tagline: "{repoCount} repos tracked", pitch: "PITCH", footer: "FOOT" },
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

    it("substitutes the live repo count into SITE copy, leaving no {repoCount} token", () => {
        const r = files.get("README.md")!
        expect(r).not.toContain("{repoCount}")
        // 4 repos in the fixture -> floor to nearest 100 -> "0+"
        expect(r).toContain("0+ repos tracked")
    })

    it("README carries pitch, badges, stat table, and slash-subdomain deep-link", () => {
        const r = files.get("README.md")!
        expect(r).toContain("PITCH")
        expect(r).toContain("![")                          // a badge
        expect(r).toContain("| ")                          // a table row
        expect(r).toContain("(domains/code.md)")
        expect(r).toContain("domains/code.md#generation")
    })

    it("introduces domains, types, and subdomains with their copy in the README TOCs", () => {
        const r = files.get("README.md")!
        expect(r).toContain("blurb-Code")        // domain tagline (first sentence of blurb)
        expect(r).toContain("blurb-Library")     // type tagline
        expect(r).toContain("one-Generation")    // subdomain one-liner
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

const emptyDataset = (): Dataset => ({ tools: [], resourceLists: [] })
const datasetWith = (n: number): Dataset => ({
    tools: Array.from({ length: n }, (_, i) => repo({ name: `r${i}` })),
    resourceLists: [],
})

describe("assertPublishable", () => {
    it("refuses to publish an empty dataset", () => {
        // cleanGeneratedDir deletes the generated markdown, and deploy.sh then commits
        // and pushes the result to a PUBLIC repo — so an empty dataset publishes a
        // deletion. Guard runs before any file is touched.
        expect(() => assertPublishable({ ...emptyDataset(), tools: [] })).toThrow(/empty/i)
        expect(() => assertPublishable(datasetWith(10))).not.toThrow()
    })
})
