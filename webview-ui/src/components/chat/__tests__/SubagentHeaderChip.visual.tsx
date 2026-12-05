import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders the active subagent chip in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("subagent-header-chip"))
		await applyVisualTheme(page, theme)
		const story = component.getByTestId("subagent-header-chip-story")
		await expect(story).toHaveScreenshot(`subagent-header-chip-${theme.name}.png`)
	})
}
