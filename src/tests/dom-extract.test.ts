// src/tests/dom-extract.test.ts
import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { chromium } from "playwright"
import type { Browser, Page } from "playwright"
import { EXTRACT_ARTICLE_FN as EXTRACT_FN } from "../dom-extract.ts"

// On a real X article every status anchor carries role="link" — the permalink, but also
// /photo/N, /quotes and /analytics — and their DOM order varies by post layout. Taking
// the first match therefore sometimes yields a non-canonical URL, which the pipeline
// then navigates to (opening the analytics page instead of the post).
function article(firstHref: string, handle = "alice", id = "111"): string {
    return `
<article tabindex="-1">
  <a href="${firstHref}" role="link"><div data-testid="tweetPhoto"></div></a>
  <div data-testid="User-Name"><span>Alice</span><span>@${handle}</span></div>
  <div data-testid="tweetText">a post about AI</div>
  <time datetime="2026-08-02T12:00:00.000Z">12:00</time>
  <a href="/${handle}/status/${id}" role="link">permalink</a>
  <a href="/${handle}/status/${id}/analytics" role="link">45K</a>
  <div role="group">
    <button data-testid="reply">3</button>
    <button data-testid="retweet">5</button>
    <button data-testid="like">12</button>
  </div>
</article>`
}

describe("EXTRACT_ARTICLE_FN url extraction", () => {
    let browser: Browser
    let page: Page

    const extract = () =>
        page.locator("article").first().evaluate(new Function("article", `return (${EXTRACT_FN})(article)`) as never) as Promise<{
            id: string
            url: string
            handle: string
        } | null>

    beforeAll(async () => {
        browser = await chromium.launch({ channel: "chrome" })
        page = await browser.newPage()
    })

    afterAll(async () => {
        await browser?.close()
    })

    it("returns the canonical permalink when the analytics anchor comes first", async () => {
        await page.setContent(article("/alice/status/111/analytics"))

        const raw = await extract()

        // Storing the /analytics URL makes the pipeline open the analytics page.
        expect(raw?.url).toBe("https://x.com/alice/status/111")
        expect(raw?.id).toBe("111")
    })

    it("returns the canonical permalink when a media anchor comes first", async () => {
        await page.setContent(article("/alice/status/111/photo/1"))

        const raw = await extract()

        expect(raw?.url).toBe("https://x.com/alice/status/111")
    })

    it("keeps the canonical permalink unchanged when it comes first", async () => {
        await page.setContent(article("/alice/status/111"))

        const raw = await extract()

        expect(raw?.url).toBe("https://x.com/alice/status/111")
        expect(raw?.handle).toBe("alice")
    })
})

describe("EXTRACT_ARTICLE_FN metrics", () => {
    let browser: Browser
    let page: Page

    // X swaps the like button's testid to `unlike` on posts this session has liked.
    // Since the discover loop likes posts, reading only `like` zeroed the count on
    // exactly the posts it engaged with.
    const withLikeButton = (testid: "like" | "unlike", count: string) => `
<article tabindex="-1">
  <a href="/alice/status/111" role="link">permalink</a>
  <div data-testid="User-Name"><span>Alice</span><span>@alice</span></div>
  <div data-testid="tweetText">a post</div>
  <time datetime="2026-08-02T12:00:00.000Z">12:00</time>
  <div role="group">
    <button data-testid="reply">3</button>
    <button data-testid="retweet">5</button>
    <button data-testid="${testid}">${count}</button>
  </div>
</article>`

    const extract = () =>
        page.locator("article").first().evaluate(new Function("article", `return (${EXTRACT_FN})(article)`) as never) as Promise<{
            metrics: { likes: number; retweets: number; replies: number }
        } | null>

    beforeAll(async () => {
        browser = await chromium.launch({ channel: "chrome" })
        page = await browser.newPage()
    })

    afterAll(async () => {
        await browser?.close()
    })

    it("reads the like count from an already-liked post's unlike button", async () => {
        await page.setContent(withLikeButton("unlike", "379"))

        const raw = await extract()

        expect(raw?.metrics.likes).toBe(379)
    })

    it("still reads the like count from a not-yet-liked post", async () => {
        await page.setContent(withLikeButton("like", "18"))

        const raw = await extract()

        expect(raw?.metrics.likes).toBe(18)
    })

    // The focal post renders views as "22.5K Views", not a bare number.
    const withViews = (text: string) => `
<article tabindex="-1">
  <a href="/alice/status/111" role="link">permalink</a>
  <div data-testid="tweetText">a post</div>
  <a href="/alice/status/111/analytics">${text}</a>
  <div role="group"><button data-testid="like">1</button></div>
</article>`

    const views = async (text: string) => {
        await page.setContent(withViews(text))
        const raw = (await page
            .locator("article")
            .first()
            .evaluate(new Function("article", `return (${EXTRACT_FN})(article)`) as never)) as { metrics: { views: number } } | null
        return raw?.metrics.views
    }

    it("parses a suffixed view count with its label", async () => {
        expect(await views("22.5K Views")).toBe(22500)
    })

    it("parses a plain view count with its label", async () => {
        expect(await views("843 Views")).toBe(843)
    })

    it("parses millions and comma-grouped counts", async () => {
        expect(await views("3.2M Views")).toBe(3200000)
        expect(await views("1,234")).toBe(1234)
    })
})
