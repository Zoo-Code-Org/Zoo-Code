import type { SubagentSnapshot } from "@roo-code/types"
import { expect, test } from "../../../playwright/coverage-fixture"
import { applyVisualTheme, visualThemes } from "../../../playwright/themes"

const agents: SubagentSnapshot[] = [
	{
		id: "51eda2",
		parent: "project",
		title: "Trace request handling",
		state: "succeeded",
		activity: "read_file src/server.ts",
		request: 3,
		started: 1000,
		ended: 18000,
		tokens: 842,
		output: "Requests enter through `src/server.ts`. The router checks each path before dispatch.",
	},
	{
		id: "a67c28",
		parent: "project",
		title: "Check test coverage",
		state: "cancelled",
		started: 2000,
		ended: 10000,
		tokens: 150,
		activity: "",
		output: "",
	},
]

for (const [index, width] of [860, 420].entries()) {
	test(`shows one finished subagent result at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 580 })
		await page.goto("/")
		await page.waitForFunction(() => typeof window.mount === "function")
		await page.evaluate(() => window.mount({ story: "subagent-monitor" }))
		await applyVisualTheme(page, visualThemes[index])
		await page.waitForFunction(() =>
			window.__vscodeMessages.some((message) => message.type === "subagentMonitorReady"),
		)
		await page.evaluate((agents) => window.postMessage({ type: "subagentSnapshot", agents }, "*"), agents)
		const monitor = page.getByRole("main")
		await monitor.getByRole("button", { name: "Finished 2" }).click()
		await expect(monitor.getByText(/Requests enter through/)).toBeVisible()
		await expect(monitor.getByRole("button", { name: "Stop" })).toHaveCount(0)
		await expect(monitor).toHaveScreenshot(`subagent-monitor-${width}.png`)
	})
}
