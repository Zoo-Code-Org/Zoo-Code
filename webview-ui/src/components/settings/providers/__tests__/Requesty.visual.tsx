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
			const iconFont = await component.locator(".codicon-refresh").evaluate(async (icon) => {
				const style = getComputedStyle(icon, "::before")
				const glyph = style.content.replace(/^["']|["']$/g, "")
				const faces = await document.fonts.load(style.font, glyph)
				await document.fonts.ready
				return (
					faces.some((face) => face.family.replace(/["']/g, "") === "codicon" && face.status === "loaded") &&
					document.fonts.check(style.font, glyph)
				)
			})
			expect(iconFont).toBe(true)
			await expect(component).toHaveScreenshot(
				`requesty-${invalid ? "invalid" : "default"}-settings-${theme.name}.png`,
			)
		})
	}
}
