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
