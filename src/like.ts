// src/like.ts
import type { Locator, Page } from "playwright"

export type LikeResult = "liked" | "already-liked" | "not-found" | "failed"

export interface LikeLogger {
    info(msg: string): void
    warn(msg: string): void
}

export interface LikeOptions {
    /** How long to wait for the focal post to render. */
    timeoutMs?: number
    /** How long to wait for the like to register after clicking. */
    confirmMs?: number
}

/**
 * Locate the focal post of a status page.
 *
 * A status page renders many <article> elements — ancestors of the thread above the
 * focal post and replies below it — and every one of them has its own action bar.
 * The focal post is the only article that links to its own status id, so anchor on
 * that rather than on document order.
 */
export function focalArticle(page: Page, postId: string): Locator {
    return page.locator(`article:has(a[href*="/status/${postId}/"], a[href$="/status/${postId}"])`).first()
}

/**
 * Like the focal post of the status page currently loaded in `page`.
 *
 * Every locator is scoped to the focal post's own article. An unscoped
 * `[data-testid="like"]` lookup walks past an already-liked focal post (whose button
 * is `unlike`) into the replies below, where the compact action bar puts the
 * views/analytics link roughly 100px to the right of the like button.
 */
export async function likeFocalPost(
    page: Page,
    postId: string,
    logger: LikeLogger,
    opts: LikeOptions = {},
): Promise<LikeResult> {
    const timeout = opts.timeoutMs ?? 15000
    const article = focalArticle(page, postId)

    try {
        await article.waitFor({ state: "visible", timeout })
    } catch {
        return "not-found"
    }

    if ((await article.locator('[data-testid="unlike"]').count()) > 0) {
        return "already-liked"
    }

    const button = article.locator('[data-testid="like"]').first()
    try {
        await button.click({ timeout: 5000 })
    } catch (e) {
        logger.warn(`like click failed: ${(e as Error).message.split("\n")[0]}`)
        return "failed"
    }

    // Confirm the like actually registered. A click that misses — or that lands on a
    // neighbouring control — otherwise gets logged as a success.
    try {
        await article.locator('[data-testid="unlike"]').first().waitFor({ state: "attached", timeout: opts.confirmMs ?? 4000 })
        return "liked"
    } catch {
        logger.warn(`like did not register on ${postId}`)
        return "failed"
    }
}
