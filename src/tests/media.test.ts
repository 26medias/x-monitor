// src/tests/media.test.ts
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { postMediaName, commentMediaName, extFromUrl, downloadMedia } from "../media.ts"

describe("media filename generation", () => {
    it("postMediaName: {tweetId}_{n}.{ext}", () => {
        expect(postMediaName("123", 0, "jpg")).toBe("123_0.jpg")
        expect(postMediaName("999999999", 3, "mp4")).toBe("999999999_3.mp4")
    })

    it("commentMediaName: {tweetId}_{commentId}_{n}.{ext}", () => {
        expect(commentMediaName("123", "456", 0, "png")).toBe("123_456_0.png")
        expect(commentMediaName("123", "456", 2, "gif")).toBe("123_456_2.gif")
    })
})

describe("extFromUrl", () => {
    it("extracts ext from canonical X CDN URL", () => {
        expect(extFromUrl("https://pbs.twimg.com/media/abc.jpg")).toBe("jpg")
        expect(extFromUrl("https://pbs.twimg.com/media/abc.png?format=png&name=large")).toBe("png")
        expect(extFromUrl("https://video.twimg.com/ext_tw_video/123/pu/vid/720x1280/abc.mp4?tag=12")).toBe("mp4")
    })

    it("falls back to provided default when no ext in URL", () => {
        expect(extFromUrl("https://example.com/foo", "jpg")).toBe("jpg")
    })

    it("respects ?format= query param when present", () => {
        expect(extFromUrl("https://pbs.twimg.com/media/abc?format=webp&name=small")).toBe("webp")
    })
})

describe("downloadMedia", () => {
    let root: string

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "x-media-"))
    })

    afterEach(() => {
        rmSync(root, { recursive: true, force: true })
    })

    it("downloads URL to target path and returns relative localPath", async () => {
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
            "base64",
        )
        const fakeFetch = async () => new Response(png, { headers: { "content-type": "image/png" } })
        const localPath = await downloadMedia({
            url: "https://example.com/x.png",
            mediaDir: join(root, "data", "2026-04-26", "media"),
            filename: "1_0.png",
            fetchImpl: fakeFetch,
        })
        expect(localPath).toBe("media/1_0.png")
        expect(existsSync(join(root, "data", "2026-04-26", "media", "1_0.png"))).toBe(true)
        const written = readFileSync(join(root, "data", "2026-04-26", "media", "1_0.png"))
        expect(written.equals(png)).toBe(true)
    })

    it("throws on non-2xx", async () => {
        const fakeFetch = async () => new Response("nope", { status: 404 })
        await expect(
            downloadMedia({
                url: "https://example.com/x.png",
                mediaDir: join(root, "data", "2026-04-26", "media"),
                filename: "1_0.png",
                fetchImpl: fakeFetch,
            }),
        ).rejects.toThrow(/404/)
    })
})
