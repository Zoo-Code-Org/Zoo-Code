import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders dynamic tool loading settings in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("mcp-dynamic-load-settings"))
		await applyVisualTheme(page, theme)
		const story = component.getByTestId("mcp-dynamic-load-settings-story")
		await expect(story.getByTestId("mcp-dynamic-load-searchTurns")).toHaveValue("7")
		await expect(story).toHaveScreenshot(`mcp-dynamic-load-settings-${theme.name}.png`)
	})
}

test("keeps dynamic tool loading inputs bounded at the reflow width", async ({ mount, page }) => {
	const component = mountedStory(await mount("mcp-dynamic-load-settings"))
	const story = component.getByTestId("mcp-dynamic-load-settings-story")
	const input = story.getByTestId("mcp-dynamic-load-searchK")

	await expectBoundedLayout(page, story, {
		actionRows: [input.locator("..")],
		focusedControl: input,
	})
})
