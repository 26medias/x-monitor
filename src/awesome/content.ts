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
