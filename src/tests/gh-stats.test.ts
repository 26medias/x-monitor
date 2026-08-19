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

describe("fetchRepoStats: blocked repositories", () => {
    // GitHub serves DMCA takedowns and ToS blocks as 403/451 "Repository access blocked",
    // with the hourly quota completely untouched. Reading those as rate-limited aborted
    // every sweep from 2026-08-03 to 2026-08-18 while the log reported ~4990 requests left.
    const blockBody = (reason: string) => ({
        message: "Repository access blocked",
        block: { reason, created_at: "2026-07-15T15:39:40Z", html_url: "https://github.com/tos" },
    })

    it("maps a 451 legal takedown to blocked, not transient", async () => {
        const f = async () => res(451, blockBody("dmca"), { "x-ratelimit-remaining": "4995" })
        expect(await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).toMatchObject({
            kind: "blocked",
            reason: "dmca",
            remaining: 4995,
        })
    })

    it("maps a 403 ToS block to blocked while quota remains", async () => {
        const f = async () => res(403, blockBody("tos"), { "x-ratelimit-remaining": "4994" })
        expect(await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).toMatchObject({
            kind: "blocked",
            reason: "tos",
        })
    })

    it("still reads a secondary rate limit as rate-limited, though it is a 403 with quota left", async () => {
        // The dangerous confusion: blocked stamps gone_at, so misreading a secondary rate
        // limit as a block would mark a whole slice of live repos dead.
        const f = async () =>
            res(403, { message: "You have exceeded a secondary rate limit" }, { "x-ratelimit-remaining": "4321" })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("rate-limited")
    })

    it("falls back to forbidden, never rate-limited, when a 403 body cannot be read", async () => {
        // rate-limited aborts the whole sweep. An unidentifiable 403 is not evidence that
        // our quota is gone, so it must not be able to stop the run.
        const f = async () => new Response("<html>gateway</html>", { status: 403 })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("forbidden")
    })

    it("reads a 451 that does not identify itself as a GitHub takedown as forbidden", async () => {
        // 451 is a status any filtering middlebox can serve, so `blocked` — the only kind
        // that walks a repo towards gone_at — demands positive GitHub provenance.
        //
        // But it must NOT fall through to `transient`, which leaves the row untouched:
        // this condition repeats every hour, so the row would keep stats_checked_at NULL,
        // lead the staleness queue forever and starve everything behind it. That is the
        // original outage one status code over, and silent — `transient` exits 0.
        const at = async (body: string) =>
            (await fetchRepoStats("a/b", "t", (async () => new Response(body, { status: 451 })) as unknown as typeof fetch))
                .kind
        expect(await at("<html>Blocked by order of the regulator</html>")).toBe("forbidden")
        expect(await at("")).toBe("forbidden")
        expect(await at(JSON.stringify({ error: "geo-restricted", vendor: "SquidGuard" }))).toBe("forbidden")
    })

    it("does not starve a real takedown whose body fails to arrive", async () => {
        // AbortSignal.timeout covers the body read too, so a genuine GitHub takedown that
        // responds slowly loses its body — and would be slow again next hour, forever.
        const f = async () =>
            new Response(new ReadableStream({ start: (c) => c.error(new Error("aborted")) }), { status: 451 })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("forbidden")
    })

    it("does not accept a `block` array as a takedown", async () => {
        const f = async () => res(403, { message: "nope", block: [] }, { "x-ratelimit-remaining": "4000" })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).not.toBe("blocked")
    })

    it("still recognises the block message with trailing punctuation", async () => {
        // Exact-match would flip a real takedown into rate-limited, which aborts the run.
        const f = async () => res(403, { message: "Repository access blocked." }, { "x-ratelimit-remaining": "4000" })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("blocked")
    })
})

describe("fetchRepoStats: 403s that are about the repo, not our quota", () => {
    // These are permanent, repo-specific and carry full quota. Classifying them as
    // rate-limited aborts the sweep, and — because an aborted run writes nothing — the
    // row keeps stats_checked_at NULL and leads the staleness queue again next hour.
    // That is the 15-day August 2026 outage, and takedowns were only one instance of it.
    const cases = [
        "Resource not accessible by personal access token",
        "Resource protected by organization SAML enforcement",
        "Although you appear to have the correct authorization credentials, the `acme` organization has an IP allow list enabled",
        "Resource not accessible by integration",
    ]
    for (const message of cases) {
        it(`maps "${message.slice(0, 40)}…" to forbidden`, async () => {
            const f = async () => res(403, { message }, { "x-ratelimit-remaining": "4993" })
            expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("forbidden")
        })
    }

    it("keeps every genuine rate-limit shape as rate-limited, on 403 and on 429", async () => {
        const shapes = [
            async () => res(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" }),
            async () => res(403, { message: "You have exceeded a secondary rate limit" }, { "x-ratelimit-remaining": "4321" }),
            async () => res(403, { message: "You have triggered an abuse detection mechanism" }),
            async () => res(429, { message: "You have exceeded a secondary rate limit" }, { "x-ratelimit-remaining": "4321" }),
            async () => res(429, {}, { "x-ratelimit-remaining": "0" }),
            // 429 backs off on the status alone: it is a throttling statement, not an
            // overloaded code, so it needs no corroborating quota evidence.
            async () => res(429, {}, {}),
        ]
        for (const f of shapes) {
            expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("rate-limited")
        }
    })

    it("does not let a bare Retry-After stop the whole sweep", async () => {
        // Any WAF or CDN can attach Retry-After to one repo's path, and `rate-limited` is
        // the one classification that halts the run — leaving that row unstamped at the
        // head of the queue forever. GitHub's own throttling always names itself in the
        // message, so requiring that costs nothing real.
        const f = async () =>
            res(403, { message: "Forbidden" }, { "retry-after": "60", "x-ratelimit-remaining": "4991" })
        expect((await fetchRepoStats("a/b", "t", f as unknown as typeof fetch)).kind).toBe("forbidden")
    })
})
