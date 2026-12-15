import { expect, test } from "../../../../playwright/coverage-fixture"

test("shows both chat links to the subagent monitor", async ({ page }) => {
	await page.goto("/")
	await page.waitForFunction(() => typeof window.mount === "function")
	await page.evaluate(() => window.mount({ story: "subagent-chat" }))
	const chat = page.getByTestId("subagent-chat")
	await expect(chat.getByRole("button", { name: "Show Subagents" })).toHaveCount(2)
	await expect(chat).toHaveScreenshot("subagent-chat.png")
})
