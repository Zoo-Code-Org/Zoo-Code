import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders the subagent activity feed in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("subagent-activity-feed"))
		await applyVisualTheme(page, theme)
		const story = component.getByTestId("subagent-activity-feed-story")
		await expect(story).toHaveScreenshot(`subagent-activity-feed-${theme.name}.png`)
	})
}
