// src/tests/gh-stats.test.ts
import { describe, it, expect } from "vitest"
import { fetchRepoStats } from "../gh-stats.ts"

const res = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers })

const okBody = {
    full_name: "a/b",
    stargazers_count: 80,
    forks_count: 4,
    language: "C#",
    pushed_at: "2026-08-01T00:00:00Z",
    archived: false,
}

describe("fetchRepoStats", () => {
    it("maps 200 to ok with the stats", async () => {
        const f = async () => res(200, okBody, { "x-ratelimit-remaining": "4999" })
        expect(await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).toMatchObject({
            kind: "ok",
            stats: { stars: 80, forks: 4 },
        })
    })

    it("distinguishes 404 from 401 and 500", async () => {
        const at = async (s: number) =>
            await fetchRepoStats("a/b", "t", (async () => res(s, {})) as unknown as typeof fetch)
        expect((await at(404)).kind).toBe("not-found")
        expect((await at(401)).kind).toBe("auth-failed")
        expect((await at(500)).kind).toBe("transient")
    })

    it("treats a 403 with no quota left as rate-limited, not as a dead repo", async () => {
        // Collapsing this into not-found would stamp gone_at on live repos during a rate-limit event.
        const f = async () => res(403, {}, { "x-ratelimit-remaining": "0" })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("rate-limited")
    })

    it("maps a thrown network error to transient", async () => {
        expect(
            (
                await fetchRepoStats("a/b", "t", (async () => {
                    throw new Error("ECONNRESET")
                }) as unknown as typeof fetch)
            ).kind,
        ).toBe("transient")
    })

    it("sends the token as a bearer credential on the repo endpoint", async () => {
        // A dropped Authorization header degrades the shared quota from 5000/hr to 60/hr
        // without failing anything, so the sweep would silently stall mid-run.
        let seen: { url: string; headers: Headers } | null = null
        const f = async (url: string, init: RequestInit) => {
            seen = { url, headers: new Headers(init.headers) }
            return res(200, okBody, { "x-ratelimit-remaining": "4999" })
        }
        await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)
        const call = seen as unknown as { url: string; headers: Headers }
        expect(call.url).toBe("https://api.github.com/repos/a/b")
        expect(call.headers.get("authorization")).toBe("Bearer t")
    })

    it("omits the Authorization header entirely when there is no token", async () => {
        // GitHub answers 401 to `Bearer undefined`, which would abort the whole run.
        let seen: Headers | null = null
        const f = async (_url: string, init: RequestInit) => {
            seen = new Headers(init.headers)
            return res(200, okBody, {})
        }
        const out = await fetchRepoStats("a/b", undefined, f as unknown as typeof fetch)
        expect((seen as unknown as Headers).has("authorization")).toBe(false)
        expect(out.kind).toBe("ok")
    })

    it("treats 429 as rate-limited too", async () => {
        const f = async () => res(429, {}, {})
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("rate-limited")
    })

    it("maps a body that is not the expected repo shape to transient", async () => {
        // A proxy interstitial served with 200 must not be written to the corpus as 0 stars.
        const f = async () => res(200, { message: "Not Found" }, {})
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("transient")
    })
})
