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
