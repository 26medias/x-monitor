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
