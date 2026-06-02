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
