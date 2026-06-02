import "dotenv/config"
import { connectBrowser, delay } from "./browser.ts"
import { Logger } from "./log.ts"

const TIMEOUT_MS = 5 * 60 * 1000
const CDP_URL = process.env.CDP_URL ?? "http://localhost:9222"

async function main(): Promise<number> {
    const logger = new Logger()
    let launched
    try {
        launched = await connectBrowser({ cdpUrl: CDP_URL })
    } catch (e) {
        logger.error(
            "connect",
            `cannot connect to Chrome at ${CDP_URL}. start Chrome first: ./start-chrome.sh — ${(e as Error).message}`,
        )
        return 1
    }
    try {
        logger.info(`connected to Chrome at ${CDP_URL}`)
        logger.info("opening x.com — log in manually in the Chrome window")
        await launched.page.goto("https://x.com/login", { waitUntil: "domcontentloaded" })
        logger.info(`waiting up to ${TIMEOUT_MS / 1000}s for url to reach /home`)

        try {
            await launched.page.waitForURL((url) => url.toString().includes("/home"), { timeout: TIMEOUT_MS })
        } catch {
            logger.error("login", "timed out — login not completed")
            return 1
        }

        await delay(1500, 2500)
        logger.info("login confirmed; cookies persisted in Chrome profile")
        return 0
    } finally {
        await launched.close()
    }
}

main().then((code) => process.exit(code), (e) => {
    console.error(e)
    process.exit(1)
})
