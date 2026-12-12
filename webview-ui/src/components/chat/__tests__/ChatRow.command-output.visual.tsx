import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"

test("renders collapsed and expanded command-output read groups", async ({ mount }) => {
	const story = mountedStory(await mount("grouped-command-output-reads"))
	await expect(story).toHaveScreenshot("grouped-command-output-reads.png")
})
