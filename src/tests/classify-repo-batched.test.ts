// src/tests/classify-repo-batched.test.ts
import { describe, it, expect, vi } from "vitest"
import { classifyReposBatched, REPO_BATCH_SIZE, type BatchLogger } from "../classify-repo.ts"
import type { LlmClient } from "../llm.ts"
import type { RepoForClassification } from "../classify-repo.ts"

const mkRepos = (n: number, from = 0): RepoForClassification[] =>
    Array.from({ length: n }, (_, i) => ({
        idx: from + i,
        owner: "acme",
        name: `repo-${from + i}`,
        ghDescription: "d",
        language: "Python",
        topics: [],
        tweetText: "",
    }))

const row = (idx: number) => ({
    idx,
    description: "d",
    domain: "Other",
    subdomain: "Other",
    repo_type: "Library",
    platforms: [],
    targets: [],
    is_resource_list: false,
})

/** Answers every batch with locally-numbered rows 0..k-1, like a real model. */
const localNumbering = (): LlmClient => ({
    provider: "inception",
    model: "mercury-2",
    classify: vi.fn(async (prompt: string) => {
        const count = (prompt.match(/"idx":/g) ?? []).length
        return JSON.stringify(Array.from({ length: count }, (_, i) => row(i)))
    }),
})

const mkLogger = (): BatchLogger & { warns: string[]; errors: string[] } => {
    const warns: string[] = []
    const errors: string[] = []
    return { warns, errors, warn: (m) => warns.push(m), error: (_s, m) => errors.push(m) }
}

describe("classifyReposBatched", () => {
    it("splits into batches of REPO_BATCH_SIZE", async () => {
        const client = localNumbering()
        await classifyReposBatched(mkRepos(25), client, mkLogger())
        expect(client.classify).toHaveBeenCalledTimes(2)
    })

    it("maps a locally-numbered second batch back onto global indices", async () => {
        const out = await classifyReposBatched(mkRepos(25), localNumbering(), mkLogger())
        expect(out).not.toBeNull()
        expect(out!.size).toBe(25)
        // The failure this guards: without remapping, 20-24 would be missing and
        // 0-4 would have been overwritten by the second batch.
        for (let i = 0; i < 25; i++) expect(out!.has(i)).toBe(true)
    })

    it("preserves non-zero starting indices", async () => {
        const out = await classifyReposBatched(mkRepos(5, 100), localNumbering(), mkLogger())
        expect([...out!.keys()].sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104])
    })

    it("drops out-of-range indices instead of trusting them", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "mercury-2",
            classify: vi.fn().mockResolvedValue(JSON.stringify([row(0), row(999)])),
        }
        const out = await classifyReposBatched(mkRepos(2), client, mkLogger())
        expect([...out!.keys()]).toEqual([0])
    })

    it("aborts with null when a batch returns nothing", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "mercury-2",
            classify: vi.fn()
                .mockResolvedValueOnce(JSON.stringify(Array.from({ length: 20 }, (_, i) => row(i))))
                .mockResolvedValueOnce("not json"),
        }
        const logger = mkLogger()
        const out = await classifyReposBatched(mkRepos(25), client, logger)
        expect(out).toBeNull()
        expect(logger.errors.join(" ")).toMatch(/0\/5/)
    })

    it("warns but returns a map on a partial batch", async () => {
        const client: LlmClient = {
            provider: "inception",
            model: "mercury-2",
            classify: vi.fn().mockResolvedValue(JSON.stringify([row(0)])),
        }
        const logger = mkLogger()
        const out = await classifyReposBatched(mkRepos(3), client, logger)
        expect(out!.size).toBe(1)
        expect(logger.warns.join(" ")).toMatch(/1\/3/)
    })

    it("returns an empty map without calling the model for an empty input", async () => {
        const client = localNumbering()
        const out = await classifyReposBatched([], client, mkLogger())
        expect(out).toEqual(new Map())
        expect(client.classify).not.toHaveBeenCalled()
    })

    it("exports a batch size matching reclassify's", () => {
        expect(REPO_BATCH_SIZE).toBe(20)
    })
})
