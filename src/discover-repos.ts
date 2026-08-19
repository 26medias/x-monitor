// src/discover-repos.ts
import "dotenv/config"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DatabaseSync } from "node:sqlite"
import { authenticate } from "./auth.ts"
import { connectBrowser, delay, rand } from "./browser.ts"
import { classifyPosts } from "./classify.ts"
import { makeLlmClient, type LlmClient } from "./llm.ts"
import { scrapeFeed } from "./scrape-feed.ts"
import { scrapePostPage } from "./scrape-post.ts"
import { Logger } from "./log.ts"
import { fetchRepoInfo, parseGitHubRepo, resolveUrl, type GitHubRepo } from "./resolve-links.ts"
import type { CliOptions, Post } from "./types.ts"
import type { RepoRecord } from "./csv.ts"
import { DB_PATH, openDb } from "./db.ts"
import { insertRepos, loadExistingUrls } from "./repos-repo.ts"
import { dailyBackup } from "./backup-db.ts"
import { classifyReposBatched, type RepoForClassification } from "./classify-repo.ts"
import { likeFocalPost } from "./like.ts"

/* ── Link collection ────────────────────────────────────────────── */

interface LinkWithContext {
    url: string
    tweetText: string
    sourcePostId: string
    sourcePostUrl: string
    qualifiesForLike: boolean
}

function collectLinks(posts: Post[]): LinkWithContext[] {
    const seen = new Set<string>()
    const out: LinkWithContext[] = []
    for (const post of posts) {
        for (const link of post.links) {
            if (seen.has(link)) continue
            seen.add(link)
            out.push({ url: link, tweetText: post.text, sourcePostId: post.id, sourcePostUrl: post.url, qualifiesForLike: true })
        }
        for (const c of post.comments) {
            const sameAuthor = c.author.handle === post.author.handle
            for (const link of c.links) {
                if (seen.has(link)) continue
                seen.add(link)
                out.push({ url: link, tweetText: c.text, sourcePostId: post.id, sourcePostUrl: post.url, qualifiesForLike: sameAuthor })
            }
        }
    }
    return out
}

/* ── Repo resolution ─────────────────────────────────────────────── */

interface ResolvedRepo {
    repo: GitHubRepo
    tweetText: string
    sourcePostId: string
    sourcePostUrl: string
    qualifiesForLike: boolean
}

/* ── CLI ─────────────────────────────────────────────────────────── */

interface DiscoverOptions extends CliOptions {
    like: boolean
    timer: number
    timerVariation: number
}

function parseFlags(argv: string[]): DiscoverOptions {
    const out: DiscoverOptions = { subject: "AI", maxPosts: 10, topComments: 20, threshold: 0.7, like: false, timer: 0, timerVariation: 0 }
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], next = argv[i + 1]
        if (a === "--subject" && next) { out.subject = next; i++ }
        else if (a === "--max-posts" && next) { out.maxPosts = parseInt(next, 10); i++ }
        else if (a === "--top-comments" && next) { out.topComments = parseInt(next, 10); i++ }
        else if (a === "--threshold" && next) { out.threshold = parseFloat(next); i++ }
        else if (a === "--like") out.like = true
        else if (a === "--timer" && next) { out.timer = parseInt(next, 10); i++ }
        else if (a === "--timer-variation" && next) { out.timerVariation = parseInt(next, 10); i++ }
    }
    return out
}

/* ── Core run ────────────────────────────────────────────────────── */

export interface RunContext {
    opts: DiscoverOptions
    dbPath: string
    logger: Logger
    cdpUrl: string
    llm: LlmClient
    ghToken: string | undefined
}

/**
 * Exit code for a fault that waiting cannot fix — today, a store this code cannot open.
 *
 * The `--timer` loop discarded `runOnce`'s return value entirely, so a schema mismatch
 * produced an infinite silent failure loop: `list-units --failed` stayed empty, the unit
 * stayed `active`, and discovery was simply dead. That is exactly how discovery died
 * unnoticed for 10 days. A failed scrape may well succeed in 15 minutes; a database this
 * binary cannot open never will, so it must end the process and let systemd mark it failed.
 */
export const UNRECOVERABLE_EXIT = 2

export async function runOnce(ctx: RunContext): Promise<number> {
    const { opts, dbPath, logger, cdpUrl, llm, ghToken } = ctx

    // Opened before the browser: an unmigrated or missing store must fail immediately
    // rather than after a full scrape whose results would then have nowhere to go.
    let db: DatabaseSync
    try {
        db = openDb(dbPath)
    } catch (e) {
        logger.error("db", (e as Error).message)
        return UNRECOVERABLE_EXIT
    }

    let launched
    try {
        launched = await connectBrowser({ cdpUrl })
    } catch (e) {
        db.close()
        logger.error("connect", `cannot connect to Chrome at ${cdpUrl}. run ./start-chrome.sh first — ${(e as Error).message}`)
        return 1
    }

    try {
        await authenticate({ page: launched.page, logger })

        // 1. Scrape feed
        logger.info(`scraping feed (max ${opts.maxPosts})`)
        const feedPosts = await scrapeFeed(launched.page, opts.maxPosts, opts.subject, logger)
        logger.info(`scanned ${feedPosts.length} posts`)

        // 2. Classify
        logger.info(`classifying against "${opts.subject}" via ${llm.provider} (${llm.model})`)
        const classifications = await classifyPosts(feedPosts, opts.subject, llm)
        for (const p of feedPosts) {
            const c = classifications.get(p.id)
            if (c) p.category = c
        }
        const matchedPosts = feedPosts.filter((p) => p.category.matched)
        logger.info(`${matchedPosts.length} of ${feedPosts.length} matched`)

        // 3. Scrape post pages (full text + comments)
        const fullPosts: Post[] = []
        for (let i = 0; i < matchedPosts.length; i++) {
            const post = matchedPosts[i]
            try {
                const full = await scrapePostPage(launched.page, post, opts.topComments, logger)
                fullPosts.push(full)
                logger.info(`[${i + 1}/${matchedPosts.length}] @${full.author.handle}: scraped`)
                await delay(3000, 6000)
            } catch (e) {
                logger.error("post", (e as Error).message, post.id)
            }
        }

        // 4. Collect links and resolve to GitHub repos
        const links = collectLinks(fullPosts)
        logger.info(`resolving ${links.length} unique links`)

        const existingUrls = loadExistingUrls(db)
        const resolved: ResolvedRepo[] = []

        for (let i = 0; i < links.length; i++) {
            const { url, tweetText, sourcePostId, sourcePostUrl, qualifiesForLike } = links[i]
            try {
                const finalUrl = await resolveUrl(url)
                const parsed = parseGitHubRepo(finalUrl)
                if (!parsed) continue

                const repoUrl = `https://github.com/${parsed.owner}/${parsed.name}`.toLowerCase()
                if (existingUrls.has(repoUrl)) {
                    logger.info(`  [${i + 1}/${links.length}] ${repoUrl} (already tracked)`)
                    continue
                }

                const info = await fetchRepoInfo(parsed.owner, parsed.name, ghToken)
                if (!info) {
                    logger.warn(`  [${i + 1}/${links.length}] ${repoUrl} — not found on GitHub`)
                    continue
                }

                resolved.push({ repo: info, tweetText, sourcePostId, sourcePostUrl, qualifiesForLike })
                existingUrls.add(info.url.toLowerCase())
                logger.info(`  [${i + 1}/${links.length}] ${info.url} ★${info.stars}`)
            } catch (e) {
                logger.warn(`  [${i + 1}/${links.length}] failed: ${url} — ${(e as Error).message}`)
            }
        }

        if (resolved.length === 0) {
            logger.info("no new GitHub repos discovered")
            return 0
        }

        // 5. Like posts that link to GitHub repos
        if (opts.like) {
            const postsToLike = new Map<string, string>()
            for (const r of resolved) {
                if (r.qualifiesForLike) postsToLike.set(r.sourcePostId, r.sourcePostUrl)
            }
            if (postsToLike.size > 0) {
                logger.info(`liking ${postsToLike.size} posts`)
                for (const [postId, postUrl] of postsToLike) {
                    try {
                        await launched.page.goto(postUrl, { waitUntil: "domcontentloaded" })
                        await delay(800, 1600)
                        const result = await likeFocalPost(launched.page, postId, logger)
                        if (result === "liked") logger.info(`  liked ${postUrl}`)
                        else if (result === "already-liked") logger.info(`  ${postUrl} (already liked)`)
                        else if (result === "not-found") logger.warn(`  ${postUrl} never rendered — not liked`)
                        else logger.warn(`  ${postUrl} — not liked`)
                        await delay(1000, 2000)
                    } catch (e) {
                        logger.warn(`  failed to like ${postUrl}: ${(e as Error).message}`)
                    }
                }
            }
        }

        // 6. Classify repos (multi-facet, batched)
        logger.info(`classifying ${resolved.length} repos`)
        const forClassifier: RepoForClassification[] = resolved.map((r, i) => ({
            idx: i,
            owner: r.repo.owner,
            name: r.repo.name,
            ghDescription: r.repo.description,
            language: r.repo.language,
            topics: r.repo.topics,
            tweetText: r.tweetText,
        }))
        const classMap = await classifyReposBatched(forClassifier, llm, logger)
        if (classMap === null) return 1

        // 7. Insert into the store (the CSV is exported from it at publish time)
        const newRows: RepoRecord[] = resolved.map((r, i) => {
            const c = classMap.get(i)
            return {
                repo_author: r.repo.owner,
                repo_name: r.repo.name,
                repo_url: r.repo.url,
                stars: String(r.repo.stars),
                postid: r.sourcePostId,
                description: c?.description ?? r.repo.description,
                domain: c?.domain ?? "Other",
                subdomain: c?.subdomain ?? "Other",
                repo_type: c?.repo_type ?? "Library",
                language: r.repo.language ?? "",
                platforms: (c?.platforms ?? []).join(";"),
                targets: (c?.targets ?? []).join(";"),
                is_resource_list: String(c?.is_resource_list ?? false),
            }
        })

        // Snapshot before the day's first write, so the retained copy is the earliest
        // state of the day rather than one already carrying whatever a bad run did.
        const nowIso = new Date().toISOString()
        dailyBackup(db, join(dirname(dbPath), "backups"), nowIso, 14, logger)

        // The unique index settles anything `existingUrls` missed, so `inserted` can be
        // lower than `newRows.length` without that being a failure.
        const inserted = insertRepos(db, newRows, nowIso)

        logger.info(`inserted ${inserted} of ${newRows.length} new repos into ${dbPath}`)
        for (const row of newRows) {
            logger.info(`  ${row.repo_author}/${row.repo_name} [${row.domain}/${row.subdomain} · ${row.repo_type} · ${row.language || "?"}]`)
        }
        return 0
    } catch (e) {
        logger.error("fatal", (e as Error).message)
        return 1
    } finally {
        await launched.close()
        db.close()
    }
}

/* ── Main ────────────────────────────────────────────────────────── */

async function main(): Promise<number> {
    const here = dirname(fileURLToPath(import.meta.url))
    const rootDir = resolve(here, "..")
    const dbPath = resolve(rootDir, DB_PATH)
    const opts = parseFlags(process.argv.slice(2))
    const logger = new Logger()

    let llm: LlmClient
    try {
        llm = makeLlmClient(process.env)
    } catch (e) {
        logger.error("config", (e as Error).message)
        return 1
    }
    logger.info(`classifier: ${llm.provider} (${llm.model})`)

    const cdpUrl = process.env.CDP_URL ?? "http://localhost:9222"
    const ghToken = process.env.GITHUB_TOKEN
    const ctx: RunContext = { opts, dbPath, logger, cdpUrl, llm, ghToken }

    let lastCode = 0
    while (true) {
        logger.info(`── run started at ${new Date().toISOString()} ──`)
        lastCode = await runOnce(ctx)

        if (opts.timer <= 0) return lastCode
        if (lastCode === UNRECOVERABLE_EXIT) {
            // Do NOT sleep and retry: see UNRECOVERABLE_EXIT. Ending the process is the
            // only alarm channel this appliance has.
            logger.error("fatal", "unrecoverable error — exiting so the unit is marked failed")
            return lastCode
        }

        const variation = opts.timerVariation > 0 ? rand(-opts.timerVariation, opts.timerVariation) : 0
        const waitMin = Math.max(1, opts.timer + variation)
        const waitMs = waitMin * 60_000
        logger.info(`next run in ~${Math.round(waitMin)} minutes`)
        await new Promise((r) => setTimeout(r, waitMs))
    }
}

// Guarded like every other entry point in this repo: without it, merely importing this
// module starts a full scrape-and-classify run, which makes it untestable and would fire
// the whole pipeline from any tooling that touches the file.
if (import.meta.url === `file://${process.argv[1]}`) {
    main().then(
        (code) => process.exit(code),
        (e) => {
            console.error(e)
            process.exit(1)
        },
    )
}
