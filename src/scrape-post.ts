// src/scrape-post.ts
import type { Page } from "playwright"
import { delay, humanScroll } from "./browser.ts"
import { EXTRACT_ARTICLE_FN as EXTRACT_FN } from "./dom-extract.ts"
import type { Comment, Media, MediaKind, Post } from "./types.ts"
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


function rawToComment(r: RawArticle): Comment {
    return {
        id: r.id,
        url: r.url,
        author: {
            handle: r.handle,
            displayName: r.displayName,
            verified: r.verified,
            avatarUrl: r.avatarUrl ?? undefined,
        },
        text: r.text,
        timestamp: r.timestamp ?? "",
        metrics: r.metrics,
        media: r.mediaUrls.map((m) => ({
            type: m.type,
            url: m.url,
            localPath: "",
            width: m.width,
            height: m.height,
        })),
        links: r.links,
        hashtags: r.hashtags,
        mentions: r.mentions,
        is_repost: r.isRepost,
        original_author: r.originalAuthor ?? undefined,
        quoted_post: r.quoted
            ? {
                  id: r.quoted.id,
                  url: r.quoted.url,
                  author: { handle: r.quoted.handle, displayName: r.quoted.displayName, verified: false },
                  text: r.quoted.text,
                  timestamp: r.quoted.timestamp ?? "",
                  media: r.quoted.mediaUrls.map((m) => ({ type: m.type, url: m.url, localPath: "" })),
              }
            : undefined,
    }
}

export async function scrapePostPage(
    page: Page,
    post: Post,
    topComments: number,
    logger: Logger,
): Promise<Post> {
    logger.info(`opening ${post.url}`)
    await page.goto(post.url, { waitUntil: "domcontentloaded" })
    await delay(2500, 4500)

    const articles = await page.locator("article").all()
    if (articles.length === 0) {
        throw new Error(`no articles rendered on ${post.url}`)
    }

    let updated: Post = post
    try {
        const raw = (await articles[0].evaluate(new Function("article", `return (${EXTRACT_FN})(article)`) as never)) as RawArticle | null
        if (raw) {
            updated = {
                ...post,
                text: raw.text,
                timestamp: raw.timestamp ?? post.timestamp,
                metrics: raw.metrics,
                media: raw.mediaUrls.map((m) => ({ type: m.type, url: m.url, localPath: "", width: m.width, height: m.height })),
                links: raw.links,
                hashtags: raw.hashtags,
                mentions: raw.mentions,
                author: {
                    handle: raw.handle || post.author.handle,
                    displayName: raw.displayName || post.author.displayName,
                    verified: raw.verified,
                    avatarUrl: raw.avatarUrl ?? post.author.avatarUrl,
                },
                is_repost: raw.isRepost,
                original_author: raw.originalAuthor ?? post.original_author,
                quoted_post: raw.quoted
                    ? {
                          id: raw.quoted.id,
                          url: raw.quoted.url,
                          author: { handle: raw.quoted.handle, displayName: raw.quoted.displayName, verified: false },
                          text: raw.quoted.text,
                          timestamp: raw.quoted.timestamp ?? "",
                          media: raw.quoted.mediaUrls.map((m) => ({ type: m.type, url: m.url, localPath: "" })),
                      }
                    : post.quoted_post,
            }
        }
    } catch (e) {
        const err = `failed to extract canonical post: ${(e as Error).message}`
        updated = { ...updated, _errors: [...(updated._errors ?? []), err] }
        logger.warn(err)
    }

    const commentMap = new Map<string, Comment>()
    let emptyScrolls = 0
    while (commentMap.size < topComments && emptyScrolls < 4) {
        const articleLocs = await page.locator("article").all()
        let added = 0
        for (let i = 1; i < articleLocs.length; i++) {
            try {
                const raw = (await articleLocs[i].evaluate(new Function("article", `return (${EXTRACT_FN})(article)`) as never)) as RawArticle | null
                if (!raw) continue
                if (raw.id === post.id) continue
                if (commentMap.has(raw.id)) continue
                commentMap.set(raw.id, rawToComment(raw))
                added++
                if (commentMap.size >= topComments) break
            } catch (e) {
                logger.warn(`comment extract failed: ${(e as Error).message}`)
            }
        }
        if (commentMap.size >= topComments) break
        if (added === 0) emptyScrolls++
        else emptyScrolls = 0
        await humanScroll(page)
    }

    return { ...updated, comments: Array.from(commentMap.values()).slice(0, topComments) }
}
