import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders the end button of a shared task in the empty chat in the VS Code ${theme.name} theme`, async ({
		mount,
		page,
	}) => {
		const story = mountedStory(await mount("home-actions")).getByTestId("home-actions-story")
		await applyVisualTheme(page, theme)
		const end = story.getByRole("button", { name: "End remote session" })
		await expect(end).toBeVisible()
		// The real version changes with every release.
		await story.getByRole("button", { name: /version/i }).evaluate((button) => (button.textContent = "v1.0.0"))
		await expect(story).toHaveScreenshot(`home-actions-shared-${theme.name}.png`)

		await expectBoundedLayout(page, story, { actionRows: [story.getByTestId("home-actions")], focusedControl: end })
	})
}
