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
    const toc = vm.sections.map(s => `- [${s.heading}](#${s.anchor}) — ${s.entries.length}`).join("\n")
    const sections = vm.sections.map(s =>
        `## ${s.heading}\n\n${repoList(s.entries, s.collapse, COLLAPSE_SUMMARY(s.entries.length))}`)
    return joinBlocks([banner(), `# ${vm.title}`, vm.intro, backLink(vm.backTo), toc, ...sections])
}

export function topStarredPage(vm: TopStarredPageVM): string {
    return joinBlocks([banner(), `# ${vm.title}`, vm.intro, backLink(vm.backTo), vm.entries.join("\n")])
}
