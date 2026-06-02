// src/scrape-feed.ts
import type { Page } from "playwright"
import { humanScroll } from "./browser.ts"
import { EXTRACT_ARTICLE_FN as EXTRACT_FN } from "./dom-extract.ts"
import type { Author, Media, MediaKind, Metrics, Post, QuotedPost } from "./types.ts"
import type { Logger } from "./log.ts"

interface RawArticle {
    id: string
    url: string
    handle: string
    displayName: string
    verified: boolean
    avatarUrl: string | null
    text: string
    timestamp: string | null
    metrics: { likes: number; retweets: number; replies: number; views: number }
    mediaUrls: { type: MediaKind; url: string; width?: number; height?: number }[]
    links: string[]
    hashtags: string[]
    mentions: string[]
    isRepost: boolean
    originalAuthor: string | null
    quoted: { id: string; url: string; handle: string; displayName: string; text: string; timestamp: string | null; mediaUrls: { type: MediaKind; url: string }[] } | null
}


function rawToPost(r: RawArticle, scrapedAt: string, subject: string): Post {
    const author: Author = {
        handle: r.handle,
        displayName: r.displayName,
        verified: r.verified,
        avatarUrl: r.avatarUrl ?? undefined,
    }
    const metrics: Metrics = {
        likes: r.metrics.likes,
        retweets: r.metrics.retweets,
        replies: r.metrics.replies,
        views: r.metrics.views,
    }
    const media: Media[] = r.mediaUrls.map((m) => ({
        type: m.type,
        url: m.url,
        localPath: "",
        width: m.width,
        height: m.height,
    }))
    let quoted: QuotedPost | undefined
    if (r.quoted) {
        quoted = {
            id: r.quoted.id,
            url: r.quoted.url,
            author: { handle: r.quoted.handle, displayName: r.quoted.displayName, verified: false },
            text: r.quoted.text,
            timestamp: r.quoted.timestamp ?? "",
            media: r.quoted.mediaUrls.map((m) => ({ type: m.type, url: m.url, localPath: "" })),
        }
    }
    return {
        id: r.id,
        url: r.url,
        scraped_at: scrapedAt,
        author,
        text: r.text,
        timestamp: r.timestamp ?? "",
        metrics,
        media,
        links: r.links,
        hashtags: r.hashtags,
        mentions: r.mentions,
        is_repost: r.isRepost,
        original_author: r.originalAuthor ?? undefined,
        quoted_post: quoted,
        category: { matched: false, reasoning: "", subject },
        comments: [],
    }
}

export async function scrapeFeed(
    page: Page,
    maxPosts: number,
    subject: string,
    logger: Logger,
): Promise<Post[]> {
    const scrapedAt = new Date().toISOString()
    const seen = new Map<string, Post>()
    let emptyScrolls = 0

    while (seen.size < maxPosts && emptyScrolls < 5) {
        const articles = await page.locator("article").all()
        let addedThisRound = 0
        for (const articleLoc of articles) {
            try {
                const raw = (await articleLoc.evaluate(new Function("article", `return (${EXTRACT_FN})(article)`) as never)) as RawArticle | null
                if (!raw) continue
                if (seen.has(raw.id)) continue
                seen.set(raw.id, rawToPost(raw, scrapedAt, subject))
                addedThisRound++
                if (seen.size >= maxPosts) break
            } catch (e) {
                logger.warn(`feed: failed to extract article: ${(e as Error).message}`)
            }
        }
        if (seen.size >= maxPosts) break
        if (addedThisRound === 0) emptyScrolls++
        else emptyScrolls = 0
        await humanScroll(page)
    }

    if (seen.size === 0) {
        throw new Error("feed scrape: zero posts after 5 empty scrolls")
    }
    return Array.from(seen.values()).slice(0, maxPosts)
}
