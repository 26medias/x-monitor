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

// First sentence of a multi-sentence blurb — a tight inline tagline for the README TOCs.
function firstSentence(s: string): string {
    const m = s.match(/^.*?[.!?](\s|$)/)
    return (m ? m[0] : s).trim()
}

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
        desc: firstSentence(c.DOMAIN_COPY[g.domain as Domain].blurb),
    }))
    const byTypeToc: TocItem[] = types.map(t => ({
        emoji: c.TYPE_COPY[t.name as RepoType].emoji, label: t.name,
        link: `types/${fileSlug(t.name)}.md`, count: t.repos.length,
        desc: firstSentence(c.TYPE_COPY[t.name as RepoType].blurb),
    }))
    const bySubdomain: SubdomainTocGroup[] = domains.map(g => {
        const file = `domains/${fileSlug(g.domain)}.md`
        if (g.domain === "Other") return { domain: g.domain, flatLink: file, flatCount: g.total }
        return {
            domain: g.domain,
            subs: g.subgroups.map(s => ({
                label: s.subdomain, link: `${file}#${headingAnchor(s.subdomain)}`, count: s.repos.length,
                desc: c.SUBDOMAIN_COPY[g.domain as Domain][s.subdomain] ?? "",
            })),
        }
    })
    // Live repo count, rounded down to the nearest 100 with a "+" (e.g. 3,479 -> "3,400+").
    // Replaces the {repoCount} token in the authored SITE copy so the headline never goes stale.
    const repoCountLabel = `${fmt(Math.floor(totalRepos / 100) * 100)}+`
    const fill = (s: string) => s.replaceAll("{repoCount}", repoCountLabel)

    return {
        title: fill(c.SITE.title), tagline: fill(c.SITE.tagline), pitch: fill(c.SITE.pitch), footer: fill(c.SITE.footer),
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

// The publish is destructive: cleanGeneratedDir deletes every generated markdown file and
// deploy.sh then commits and pushes the result to a PUBLIC repo. A dataset that lost its rows
// therefore publishes a deletion rather than failing. Guard before anything is written.
// Shrink detection lives in exportCsv's ratio guard, which works on structured data.
export function assertPublishable(ds: Dataset): void {
    if (ds.tools.length === 0) {
        throw new Error("Refusing to publish: dataset is empty (0 tools) — check the CSV export")
    }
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
    assertPublishable(ds)
    const files = buildAllPages(ds)
    await writeOut(outDir, files)
    console.log(`Wrote ${files.size} files to ${outDir} ` +
        `(${ds.tools.length} tools, ${ds.resourceLists.length} resource lists).`)
}

if (process.argv[1] && process.argv[1].endsWith("build.ts")) {
    main().catch((err) => { console.error(err); process.exit(1) })
}
