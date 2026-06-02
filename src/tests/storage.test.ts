// src/tests/storage.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { postPath, mediaDir, writePost, todayDate } from "../storage.ts"
import type { Post } from "../types.ts"

describe("storage paths", () => {
    it("postPath: builds data/<date>/<id>.json under root", () => {
        expect(postPath("/tmp/x", "2026-04-26", "12345")).toBe("/tmp/x/data/2026-04-26/12345.json")
    })

    it("mediaDir: builds data/<date>/media under root", () => {
        expect(mediaDir("/tmp/x", "2026-04-26")).toBe("/tmp/x/data/2026-04-26/media")
    })

    it("todayDate: returns YYYY-MM-DD format", () => {
        expect(todayDate()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    })
})

describe("writePost", () => {
    let root: string

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "x-storage-"))
    })

    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    it("writes post JSON to data/<date>/<id>.json", async () => {
        const post: Post = {
            id: "999",
            url: "https://x.com/u/status/999",
            scraped_at: "2026-04-26T00:00:00.000Z",
            author: { handle: "u", displayName: "U", verified: false },
            text: "hi",
            timestamp: "2026-04-26T00:00:00.000Z",
            metrics: { likes: 0, retweets: 0, replies: 0, views: 0 },
            media: [],
            links: [],
            hashtags: [],
            mentions: [],
            is_repost: false,
            category: { matched: true, reasoning: "test", subject: "AI" },
            comments: [],
        }

        const path = await writePost(root, "2026-04-26", post)

        expect(path).toBe(`${root}/data/2026-04-26/999.json`)
        expect(existsSync(path)).toBe(true)
        const parsed = JSON.parse(readFileSync(path, "utf8"))
        expect(parsed.id).toBe("999")
        expect(parsed.author.handle).toBe("u")
    })

    it("overwrites on rerun", async () => {
        const post: Post = {
            id: "999",
            url: "https://x.com/u/status/999",
            scraped_at: "2026-04-26T00:00:00.000Z",
            author: { handle: "u", displayName: "U", verified: false },
            text: "v1",
            timestamp: "2026-04-26T00:00:00.000Z",
            metrics: { likes: 0, retweets: 0, replies: 0, views: 0 },
            media: [],
            links: [],
            hashtags: [],
            mentions: [],
            is_repost: false,
            category: { matched: true, reasoning: "", subject: "AI" },
            comments: [],
        }
        await writePost(root, "2026-04-26", post)
        await writePost(root, "2026-04-26", { ...post, text: "v2" })
        const parsed = JSON.parse(readFileSync(`${root}/data/2026-04-26/999.json`, "utf8"))
        expect(parsed.text).toBe("v2")
    })
})
