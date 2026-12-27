import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"

test("expanded file changes scroll while the summary header remains visible", async ({ mount, page }) => {
	const story = mountedStory(await mount("file-changes-long-list"))
	const header = story.getByRole("button", { name: /40 file/ })
	await header.click()

	const list = story.getByRole("region", { name: /40 file/ })
	await expect(list).toBeVisible()
	await expect(story).toHaveScreenshot("file-changes-expanded-dark.png")
	const dimensions = await list.evaluate((element) => ({
		clientHeight: element.clientHeight,
		scrollHeight: element.scrollHeight,
	}))
	expect(dimensions.clientHeight).toBeGreaterThan(0)
	expect(dimensions.scrollHeight).toBeGreaterThan(dimensions.clientHeight)

	await list.focus()
	await list.press("End")
	await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
	await expect(header).toBeInViewport()
	await expect(story.getByText("src/file-39.ts")).toBeInViewport()

	// Check the controls outside the intentionally clipped scrollport, then
	// check the expanded list again at the narrower viewport.
	await header.click()
	await expectBoundedLayout(page, story, { focusedControl: header })
	await header.press("Space")
	await expect(list).toBeVisible()
	await expect
		.poll(() => list.evaluate((element) => element.scrollWidth - element.clientWidth))
		.toBeLessThanOrEqual(1)
	await list.focus()
	await list.press("End")
	await expect(story.getByText("src/file-39.ts")).toBeInViewport()
})

test("identifies the recorded diff when the file cannot be read", async ({ mount, page }) => {
	const story = mountedStory(await mount("file-changes-long-list"))
	await story.getByRole("button", { name: /40 file/ }).click()
	const list = story.getByRole("region", { name: /40 file/ })
	const first = list.getByText("src/file-0.ts").first()
	await first.click()
	await page.evaluate(() => {
		const request = window.__vscodeMessages.findLast(
			(m) => m.type === "readFileContent" && m.text === "src/file-0.ts",
		)
		if (!request) throw new Error("No preview request")
		window.dispatchEvent(
			new MessageEvent("message", {
				data: {
					type: "fileContent",
					requestId: request.requestId,
					fileContent: { path: request.text, content: null, error: "Unavailable" },
				},
			}),
		)
	})
	await expect(story.getByRole("status")).toContainText("src/file-0.ts")
	await expect(story).toHaveScreenshot("file-changes-unavailable-dark.png")
})
