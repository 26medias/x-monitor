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

import { readmePage, type ReadmePageVM } from "../awesome/templates.ts"

const readmeVM: ReadmePageVM = {
    title: "Awesome AI Repos",
    tagline: "The best of AI, curated.",
    pitch: "We tracked 4k+ repos so you don't have to.",
    footer: "Generated automatically. Browse the live site.",
    badges: [{ label: "repos", message: "3475", color: "blue" }],
    statHeader: ["Metric", "Value"],
    statRows: [["Repos", "3,475"], ["Domains", "19"]],
    byDomain: [{ emoji: "💻", label: "Code", link: "domains/code.md", count: 664, desc: "Where AI ships software." }],
    byType: [{ emoji: "📦", label: "Library", link: "types/library.md", count: 433, desc: "Drop-in building blocks." }],
    bySubdomain: [
        { domain: "Code", subs: [{ label: "Generation", link: "domains/code.md#generation", count: 59,
            desc: "Turn a prompt into working code." }] },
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
    it("introduces every link with its description after the count pill", () => {
        expect(out).toContain("- 💻 [Code](domains/code.md) <kbd>664</kbd> — Where AI ships software.")
        expect(out).toContain("- 📦 [Library](types/library.md) <kbd>433</kbd> — Drop-in building blocks.")
        expect(out).toContain("  - [Generation](domains/code.md#generation) <kbd>59</kbd> — Turn a prompt into working code.")
    })
    it("includes the More-ways links and the footer", () => {
        expect(out).toContain("[By Language](by-language.md)")
        expect(out).toContain("[Resource Lists](resource-lists.md)")
        expect(out).toContain("Generated automatically. Browse the live site.")
    })
})
