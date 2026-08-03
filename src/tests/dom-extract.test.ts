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
