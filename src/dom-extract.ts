// src/dom-extract.ts
// Browser-side article extractor used by scrape-feed.ts and scrape-post.ts.
// Held as a String.raw template so it can be passed verbatim to page.evaluate.

export const EXTRACT_ARTICLE_FN = String.raw`
(article) => {
    const parseCount = (s) => {
        if (!s) return 0
        const t = s.replace(/,/g, "").trim().toUpperCase()
        // Not anchored at the end: the views link reads "22.5K Views", and an
        // anchored match fell through to parseInt, which yielded 22.
        const m = t.match(/^([\d.]+)([KMB]?)/)
        if (!m) {
            const n = parseInt(t, 10)
            return Number.isFinite(n) ? n : 0
        }
        const num = parseFloat(m[1])
        const mult = m[2] === "K" ? 1e3 : m[2] === "M" ? 1e6 : m[2] === "B" ? 1e9 : 1
        return Math.round(num * mult)
    }

    const link = article.querySelector('a[href*="/status/"][role="link"]')
    if (!link) return null
    const href = link.getAttribute("href")
    const m = href && href.match(/\/status\/(\d+)/)
    if (!m) return null
    const id = m[1]
    const handle = href.split("/")[1] || ""
    // Every status anchor carries role="link" — the permalink, but also /photo/N,
    // /quotes and /analytics — and their order varies by layout. Rebuild the canonical
    // permalink rather than trusting whichever href matched first, so the pipeline
    // never navigates to a media or analytics page in place of the post.
    const url = "https://x.com/" + handle + "/status/" + id

    const userNameEl = article.querySelector('[data-testid="User-Name"]')
    let displayName = ""
    let verified = false
    if (userNameEl) {
        const nameSpans = userNameEl.querySelectorAll("span")
        if (nameSpans[0]) displayName = nameSpans[0].textContent || ""
        verified = !!userNameEl.querySelector('svg[data-testid="icon-verified"]')
    }

    const avatarImg = article.querySelector('[data-testid^="UserAvatar-Container-"] img')
    const avatarUrl = avatarImg ? avatarImg.getAttribute("src") : null

    const textEl = article.querySelector('[data-testid="tweetText"]')
    let text = ""
    const links = []
    const hashtags = []
    const mentions = []
    const pushLink = (h) => { if (h && !links.includes(h)) links.push(h) }
    if (textEl) {
        text = textEl.textContent || ""
        textEl.querySelectorAll("a").forEach((a) => {
            const t = (a.textContent || "").trim()
            if (t.startsWith("#")) hashtags.push(t.slice(1))
            else if (t.startsWith("@")) mentions.push(t.slice(1))
            else if (a.href) pushLink(a.href)
        })
    }

    // External links rendered outside tweetText: card previews, link cards,
    // expanded URLs. Capture t.co shortened links and direct external https.
    article.querySelectorAll('a[role="link"][href]').forEach((a) => {
        const h = a.getAttribute("href") || ""
        if (h.startsWith("https://t.co/")) {
            pushLink(h)
        } else if (h.startsWith("https://") && !/^https:\/\/(x|twitter)\.com\//.test(h)) {
            pushLink(h)
        }
    })

    const time = article.querySelector("time")
    const timestamp = time ? time.getAttribute("datetime") : null

    const groupBtn = (testid) => article.querySelector('[data-testid="' + testid + '"]')
    const replyEl = groupBtn("reply")
    const retweetEl = groupBtn("retweet")
    // X swaps this testid to "unlike" on posts the current session has liked.
    const likeEl = groupBtn("like") || groupBtn("unlike")
    const viewLink = article.querySelector('a[href*="/analytics"]')

    const metrics = {
        replies: parseCount(replyEl ? replyEl.textContent : ""),
        retweets: parseCount(retweetEl ? retweetEl.textContent : ""),
        likes: parseCount(likeEl ? likeEl.textContent : ""),
        views: parseCount(viewLink ? viewLink.textContent : ""),
    }

    const mediaUrls = []
    article.querySelectorAll('[data-testid="tweetPhoto"] img').forEach((img) => {
        const src = img.getAttribute("src")
        if (src && src.includes("pbs.twimg.com/media/")) {
            mediaUrls.push({ type: "image", url: src, width: img.naturalWidth || undefined, height: img.naturalHeight || undefined })
        }
    })
    article.querySelectorAll("video").forEach((v) => {
        const src = v.getAttribute("src") || (v.querySelector("source") && v.querySelector("source").getAttribute("src"))
        if (src) mediaUrls.push({ type: src.includes(".mp4") ? "video" : "gif", url: src })
    })

    const socialContext = article.querySelector('[data-testid="socialContext"]')
    const isRepost = !!(socialContext && /repost|retweet/i.test(socialContext.textContent || ""))
    const originalAuthor = isRepost ? handle : null

    let quoted = null
    const quoteContainer = article.querySelector('[role="link"][tabindex="0"] [data-testid="tweetText"]')
    if (quoteContainer) {
        const qLink = article.querySelector('div[role="link"] a[href*="/status/"]')
        if (qLink) {
            const qHref = qLink.getAttribute("href") || ""
            const qm = qHref.match(/\/status\/(\d+)/)
            if (qm) {
                const qHandle = qHref.split("/")[1] || ""
                const qTime = quoteContainer.closest('div[role="link"]').querySelector("time")
                const qPhotos = []
                quoteContainer.closest('div[role="link"]').querySelectorAll('[data-testid="tweetPhoto"] img').forEach((img) => {
                    const src = img.getAttribute("src")
                    if (src) qPhotos.push({ type: "image", url: src })
                })
                quoted = {
                    id: qm[1],
                    url: "https://x.com" + qHref.split("?")[0],
                    handle: qHandle,
                    displayName: "",
                    text: quoteContainer.textContent || "",
                    timestamp: qTime ? qTime.getAttribute("datetime") : null,
                    mediaUrls: qPhotos,
                }
            }
        }
    }

    return {
        id, url, handle, displayName, verified, avatarUrl,
        text, timestamp, metrics,
        mediaUrls, links, hashtags, mentions,
        isRepost, originalAuthor, quoted,
    }
}
`
