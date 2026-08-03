// src/tests/like.test.ts
import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { chromium } from "playwright"
import type { Browser, Page } from "playwright"
import { likeFocalPost } from "../like.ts"

// Mirrors the real X status-page DOM as measured on live pages:
//  - the focal post is <article tabindex="-1"> and carries a link to its own /status/<id>/analytics
//  - its Views link sits OUTSIDE the role="group" action bar (expanded layout)
//  - replies are <article tabindex="0"> in the compact layout, where the Views link lives
//    INSIDE the action group, ~100px to the right of the like button
// X flips the button's testid from `like` to `unlike` once the like registers;
// `inert` reproduces a click that reaches the button but never takes effect.
const TOGGLE_SCRIPT = `<script>
document.addEventListener("click", function (e) {
  var b = e.target.closest && e.target.closest('[data-testid="like"]')
  if (b && b.getAttribute("data-inert") !== "true") b.setAttribute("data-testid", "unlike")
})
</script>`

function fixture(focalLikeState: "like" | "unlike", inert = false): string {
    return `
<div id="root">
  <article tabindex="-1" data-art="focal">
    <div data-testid="tweetText">focal post</div>
    <div class="meta"><a href="/alice/status/111/analytics"><span>45K</span> Views</a></div>
    <div role="group">
      <button data-testid="reply">3</button>
      <button data-testid="retweet">5</button>
      <button data-testid="${focalLikeState}"${inert ? ' data-inert="true"' : ""}>12</button>
      <button data-testid="bookmark">1</button>
    </div>
  </article>
  <article tabindex="0" data-art="reply-1">
    <div data-testid="tweetText">a reply</div>
    <div role="group">
      <button data-testid="reply">0</button>
      <button data-testid="retweet">0</button>
      <button data-testid="like">2</button>
      <a href="/bob/status/222/analytics">1.2K</a>
      <button data-testid="bookmark">0</button>
    </div>
  </article>
</div>${TOGGLE_SCRIPT}`
}

function fakeLogger() {
    const lines: string[] = []
    return {
        lines,
        info: (m: string) => lines.push(`info: ${m}`),
        warn: (m: string) => lines.push(`warn: ${m}`),
    }
}

// Record every click that reaches the page, tagged with which article it landed in.
async function trackClicks(page: Page): Promise<void> {
    await page.evaluate(() => {
        ;(window as unknown as { __clicks: string[] }).__clicks = []
        document.addEventListener(
            "click",
            (e) => {
                const el = e.target as Element
                const btn = el.closest("[data-testid]") as HTMLElement | null
                const art = el.closest("article") as HTMLElement | null
                ;(window as unknown as { __clicks: string[] }).__clicks.push(
                    `${art?.dataset.art ?? "none"}:${btn?.getAttribute("data-testid") ?? el.tagName.toLowerCase()}`,
                )
            },
            true,
        )
    })
}

const clicks = (page: Page) => page.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks)

describe("likeFocalPost", () => {
    let browser: Browser
    let page: Page

    beforeAll(async () => {
        browser = await chromium.launch({ channel: "chrome" })
        page = await browser.newPage()
    })

    afterAll(async () => {
        await browser?.close()
    })

    it("does not click anything when the focal post is already liked", async () => {
        await page.setContent(fixture("unlike"))
        await trackClicks(page)

        const result = await likeFocalPost(page, "111", fakeLogger())

        expect(result).toBe("already-liked")
        // The regression: the old selector walked past the focal post's `unlike`
        // and clicked the first REPLY's like button instead.
        expect(await clicks(page)).toEqual([])
    })

    it("clicks the like button inside the focal post's own article", async () => {
        await page.setContent(fixture("like"))
        await trackClicks(page)

        const result = await likeFocalPost(page, "111", fakeLogger())

        expect(result).toBe("liked")
        expect(await clicks(page)).toEqual(["focal:like"])
    })

    it("likes the focal post, not an ancestor rendered above it in the thread", async () => {
        // When the focal post is itself a reply, X renders the parent post ABOVE it,
        // so the focal post is no longer the first <article> on the page.
        await page.setContent(`
<div id="root">
  <article tabindex="0" data-art="ancestor">
    <div data-testid="tweetText">the parent post</div>
    <div role="group">
      <button data-testid="reply">1</button>
      <button data-testid="like">7</button>
      <a href="/carol/status/999/analytics">3K</a>
    </div>
  </article>
  <article tabindex="-1" data-art="focal">
    <div data-testid="tweetText">focal post</div>
    <div class="meta"><a href="/alice/status/111/analytics"><span>45K</span> Views</a></div>
    <div role="group">
      <button data-testid="reply">3</button>
      <button data-testid="like">12</button>
      <button data-testid="bookmark">1</button>
    </div>
  </article>
</div>${TOGGLE_SCRIPT}`)
        await trackClicks(page)

        const result = await likeFocalPost(page, "111", fakeLogger())

        expect(result).toBe("liked")
        expect(await clicks(page)).toEqual(["focal:like"])
    })

    it("reports failed when the click lands but the like never registers", async () => {
        await page.setContent(fixture("like", true))
        await trackClicks(page)

        const result = await likeFocalPost(page, "111", fakeLogger(), { confirmMs: 500 })

        // Reporting "liked" here is what made the bug invisible in the logs.
        expect(result).toBe("failed")
    })

    it("reports not-found rather than already-liked when the post never renders", async () => {
        await page.setContent(`<div id="root"></div>`)
        await trackClicks(page)

        const result = await likeFocalPost(page, "111", fakeLogger(), { timeoutMs: 500 })

        // The regression: a page that had not rendered yet was silently
        // reported as "already liked", so the post was never liked at all.
        expect(result).toBe("not-found")
    })
})
