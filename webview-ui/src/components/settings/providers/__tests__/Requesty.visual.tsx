import { expect, test } from "../../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../../playwright/themes"

for (const theme of visualThemes) {
	for (const invalid of [false, true]) {
		test(`shows the Requesty key action with invalid=${invalid} in ${theme.name}`, async ({ mount, page }) => {
			const component = mountedStory(await mount("requesty-invalid-settings", { invalid }))
			await applyVisualTheme(page, theme)
			if (invalid)
				await expect(component.getByRole("button", { name: "Create new Requesty API Key" })).toBeDisabled()
			else
				await expect(component.getByRole("link", { name: "Create new Requesty API Key" })).toHaveAttribute(
					"href",
					/^https:\/\/app\.requesty\.ai\/oauth\/authorize/,
				)
			await component.evaluate(async () => {
				await document.fonts.ready
			})
			await expect(component).toHaveScreenshot(
				`requesty-${invalid ? "invalid" : "default"}-settings-${theme.name}.png`,
			)
		})
	}
}
