import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders a pending replacement and an empty checklist in ${theme.name}`, async ({ mount, page }) => {
		const component = mountedStory(await mount("checklist-proposals"))
		await applyVisualTheme(page, theme)
		await expect(component.getByText("Check the new task")).toBeVisible()
		await expect(component.getByText("(0)", { exact: false })).toBeVisible()
		await expect(component).toHaveScreenshot(`checklist-proposals-${theme.name}.png`)
	})
}
