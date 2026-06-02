// src/resolve-links.ts

export interface GitHubRepo {
    owner: string
    name: string
    url: string
    description: string
    stars: number
    language: string | null
    topics: string[]
}

const NON_REPO_ROOTS = new Set([
    "explore", "topics", "trending", "settings", "notifications",
    "login", "signup", "orgs", "marketplace", "features", "pricing",
    "sponsors", "collections", "events", "about", "security",
])

export function parseGitHubRepo(url: string): { owner: string; name: string } | null {
    let u: URL
    try { u = new URL(url) } catch { return null }
    if (u.hostname !== "github.com") return null
    const parts = u.pathname.split("/").filter(Boolean)
    if (parts.length < 2) return null
    if (NON_REPO_ROOTS.has(parts[0])) return null
    return { owner: parts[0], name: parts[1].replace(/\.git$/, "") }
}

export async function resolveUrl(url: string): Promise<string> {
    for (const method of ["HEAD", "GET"] as const) {
        try {
            const resp = await fetch(url, {
                method,
                redirect: "follow",
                signal: AbortSignal.timeout(10_000),
                headers: { "User-Agent": "Mozilla/5.0 (compatible; link-resolver/1.0)" },
            })
            return resp.url
        } catch {
            if (method === "GET") return url
        }
    }
    return url
}

export async function fetchRepoInfo(
    owner: string,
    name: string,
    token?: string,
): Promise<GitHubRepo | null> {
    const headers: Record<string, string> = {
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "x-scraper/1.0",
    }
    if (token) headers["Authorization"] = `Bearer ${token}`
    try {
        const resp = await fetch(`https://api.github.com/repos/${owner}/${name}`, {
            headers,
            signal: AbortSignal.timeout(10_000),
        })
        if (!resp.ok) return null
        const d = await resp.json() as Record<string, unknown>
        const ownerObj = d.owner as Record<string, string> | undefined
        return {
            owner: ownerObj?.login ?? owner,
            name: (d.name as string) ?? name,
            url: (d.html_url as string) ?? `https://github.com/${owner}/${name}`,
            description: (d.description as string) ?? "",
            stars: (d.stargazers_count as number) ?? 0,
            language: (d.language as string | null) ?? null,
            topics: (d.topics as string[]) ?? [],
        }
    } catch {
        return null
    }
}
