// src/main.ts
import "dotenv/config"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { authenticate } from "./auth.ts"
import { connectBrowser, delay } from "./browser.ts"
import { classifyPosts } from "./classify.ts"
import { makeLlmClient, type LlmClient } from "./llm.ts"
import {
    commentMediaName,
    downloadMedia,
    extFromUrl,
    postMediaName,
} from "./media.ts"
import { mediaDir, todayDate, writePost } from "./storage.ts"
import { scrapeFeed } from "./scrape-feed.ts"
import { scrapePostPage } from "./scrape-post.ts"
import { Logger } from "./log.ts"
import type { CliOptions, Comment, Media, Post } from "./types.ts"

function parseFlags(argv: string[]): CliOptions {
    const out: CliOptions = { subject: "AI", maxPosts: 10, topComments: 20, threshold: 0.7 }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        const next = argv[i + 1]
        if (a === "--subject" && next) { out.subject = next; i++ }
        else if (a === "--max-posts" && next) { out.maxPosts = parseInt(next, 10); i++ }
        else if (a === "--top-comments" && next) { out.topComments = parseInt(next, 10); i++ }
        else if (a === "--threshold" && next) { out.threshold = parseFloat(next); i++ }
    }
    return out
}

async function downloadPostMedia(
    post: Post,
    rootDir: string,
    date: string,
    logger: Logger,
): Promise<Post> {
    const dir = mediaDir(rootDir, date)
    const errors: string[] = []
    const newMedia: Media[] = []
    for (let i = 0; i < post.media.length; i++) {
        const m = post.media[i]
        const ext = extFromUrl(m.url, m.type === "video" ? "mp4" : "jpg")
        const filename = postMediaName(post.id, i, ext)
        try {
            const localPath = await downloadMedia({ url: m.url, mediaDir: dir, filename })
            newMedia.push({ ...m, localPath })
        } catch (e) {
            const msg = `media download failed (${m.url}): ${(e as Error).message}`
            logger.error("media", msg, post.id)
            errors.push(msg)
            newMedia.push({ ...m, localPath: "" })
        }
    }
    const newComments: Comment[] = []
    for (const c of post.comments) {
        const cm: Media[] = []
        const cErrors: string[] = [...(c._errors ?? [])]
        for (let i = 0; i < c.media.length; i++) {
            const m = c.media[i]
            const ext = extFromUrl(m.url, m.type === "video" ? "mp4" : "jpg")
            const filename = commentMediaName(post.id, c.id, i, ext)
            try {
                const localPath = await downloadMedia({ url: m.url, mediaDir: dir, filename })
                cm.push({ ...m, localPath })
            } catch (e) {
                const msg = `comment media download failed (${m.url}): ${(e as Error).message}`
                logger.error("media", msg, c.id)
                cErrors.push(msg)
                cm.push({ ...m, localPath: "" })
            }
        }
        newComments.push({ ...c, media: cm, ...(cErrors.length ? { _errors: cErrors } : {}) })
    }
    const merged: Post = { ...post, media: newMedia, comments: newComments }
    if (errors.length) merged._errors = [...(post._errors ?? []), ...errors]
    return merged
}

async function main(): Promise<number> {
    const here = dirname(fileURLToPath(import.meta.url))
    const rootDir = resolve(here, "..")
    const opts = parseFlags(process.argv.slice(2))
    const logger = new Logger()
    const date = todayDate()

    let client: LlmClient
    try {
        client = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }
    logger.info(`classifier: ${client.provider} (${client.model})`)

    const cdpUrl = process.env.CDP_URL ?? "http://localhost:9222"
    let launched
    try {
        launched = await connectBrowser({ cdpUrl })
    } catch (e) {
        logger.error("connect", `cannot connect to Chrome at ${cdpUrl}. run ./start-chrome.sh first — ${(e as Error).message}`)
        return 1
    }
    let scanned = 0
    let matched = 0
    let written = 0

    try {
        await authenticate({
            page: launched.page,
            logger,
        })

        logger.info(`scraping feed (max ${opts.maxPosts})`)
        const feedPosts = await scrapeFeed(launched.page, opts.maxPosts, opts.subject, logger)
        scanned = feedPosts.length
        logger.info(`scanned ${scanned} posts`)

        logger.info(`classifying against subject "${opts.subject}"`)
        const classifications = await classifyPosts(feedPosts, opts.subject, client)
        for (const p of feedPosts) {
            const c = classifications.get(p.id)
            if (c) p.category = c
        }
        const matchedPosts = feedPosts.filter((p) => p.category.matched)
        matched = matchedPosts.length
        logger.info(`${matched} of ${scanned} matched subject`)

        for (let idx = 0; idx < matchedPosts.length; idx++) {
            const post = matchedPosts[idx]
            const human = idx + 1
            try {
                let full = await scrapePostPage(launched.page, post, opts.topComments, logger)
                full = await downloadPostMedia(full, rootDir, date, logger)
                await writePost(rootDir, date, full)
                written++
                const status = full._errors?.length ? "partial" : "ok"
                logger.postStatus(human, matched, full.author.handle, status)
                await delay(3000, 6000)
            } catch (e) {
                const msg = (e as Error).message
                logger.error("post", msg, post.id)
                logger.postStatus(human, matched, post.author.handle, "skipped", msg)
            }
        }

        const summary = logger.buildSummary({
            date,
            subject: opts.subject,
            scanned,
            matched,
            written,
        })
        logger.printSummary(summary)
        return written > 0 ? 0 : 1
    } catch (e) {
        logger.error("fatal", (e as Error).message)
        const summary = logger.buildSummary({
            date,
            subject: opts.subject,
            scanned,
            matched,
            written,
        })
        logger.printSummary(summary)
        return 1
    } finally {
        await launched.close()
    }
}

main().then((code) => process.exit(code), (e) => {
    console.error(e)
    process.exit(1)
})
