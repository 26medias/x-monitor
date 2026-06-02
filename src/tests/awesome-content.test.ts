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
