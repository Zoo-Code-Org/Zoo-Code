import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders a subagent group card in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("subagent-group-card"))
		await applyVisualTheme(page, theme)
		const story = component.getByTestId("subagent-group-card-story")
		await expect(story).toHaveScreenshot(`subagent-group-card-${theme.name}.png`)
	})
}
