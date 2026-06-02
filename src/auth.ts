// src/auth.ts
import type { Page } from "playwright"
import { delay } from "./browser.ts"
import type { Logger } from "./log.ts"

export interface AuthOptions {
    page: Page
    logger: Logger
}

const HOME_URL = "https://x.com/home"

function isLoggedInUrl(url: string): boolean {
    return url.includes("/home")
}

export async function authenticate(opts: AuthOptions): Promise<void> {
    const { page, logger } = opts
    logger.info("navigating to /home")
    await page.goto(HOME_URL, { waitUntil: "domcontentloaded" })
    await delay(2500, 4000)

    if (isLoggedInUrl(page.url())) {
        logger.info("session valid")
        return
    }

    throw new Error(
        `not logged in (url=${page.url()}). run \`npm run login\` once to log in via your Chrome session.`,
    )
}
