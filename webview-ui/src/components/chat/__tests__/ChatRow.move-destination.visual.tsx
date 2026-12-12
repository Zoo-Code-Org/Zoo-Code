import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders the move approval destination in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("move-approval-destination"))
		await applyVisualTheme(page, theme)

		// Lock in that the row names the source path and the destination path.
		await expect(component.getByText("drafts/note.md → src/app.ts")).toBeVisible()

		await expect(component).toHaveScreenshot(`move-approval-destination-${theme.name}.png`)
	})
}
