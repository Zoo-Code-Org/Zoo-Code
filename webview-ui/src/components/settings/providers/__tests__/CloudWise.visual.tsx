import { expect, test } from "../../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders the unconfigured CloudWise settings panel in ${theme.name}`, async ({ mount, page }) => {
		await page.setViewportSize({ width: 480, height: 900 })
		const component = mountedStory(await mount("cloudwise-settings"))
		await applyVisualTheme(page, theme)
		await page.evaluate(() => customElements.whenDefined("vscode-dropdown"))
		await expect(component.getByText("CloudWise MaaS API Key", { exact: true })).toBeVisible()
		await expect(component).toHaveScreenshot(`cloudwise-settings-${theme.name}.png`)
	})
}
