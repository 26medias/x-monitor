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
