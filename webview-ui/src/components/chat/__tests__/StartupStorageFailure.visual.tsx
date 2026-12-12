import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`shows storage repair instructions in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("startup-storage-failure"))
		await applyVisualTheme(page, theme)
		await expect(component.getByText(/Fix the task storage location, then retry/)).toBeVisible()
		await expect(component).toHaveScreenshot(`startup-storage-failure-${theme.name}.png`)
	})
}
