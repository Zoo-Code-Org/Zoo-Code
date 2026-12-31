import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

// Declared in webview-ui/src/i18n/locales/en/settings.json under
// settings:autoApprove.execute.autoDeny.label; the checkbox takes its accessible
// name from that label text, so the two must stay in sync.
const autoDenyLabel = "Auto-deny unapproved commands (never ask)"

for (const theme of visualThemes) {
	test(`renders the auto-approve settings in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("auto-approve-settings"))
		await applyVisualTheme(page, theme)
		const story = component.getByTestId("auto-approve-settings-story")
		const checkbox = story.getByRole("checkbox", { name: autoDenyLabel })
		await expect(checkbox).toBeVisible()
		await expect(checkbox).toBeChecked()
		const override = story.getByRole("checkbox", { name: "Auto-approve subtasks in other modes" })
		await expect(override).toBeVisible()
		await expect(override).not.toBeChecked()
		await expect(override).toHaveAccessibleDescription(/Turn off Mode to require approval for direct mode switches/)
		await expect(story).toHaveScreenshot(`auto-approve-settings-${theme.name}.png`)
		await story.getByRole("button", { name: "Subtasks", exact: true }).click()
		await expect(override).toBeDisabled()
		await expect(override).toHaveAccessibleDescription(/Turn on Subtasks to use this option/)
	})
}

test("shows cross-mode approval status in a narrow chat menu", async ({ mount, page }) => {
	await page.setViewportSize({ width: 320, height: 560 })
	const component = mountedStory(await mount("auto-approve-dropdown"))
	await applyVisualTheme(page, visualThemes[0])
	await component.getByTestId("auto-approve-dropdown-trigger").click()

	const menu = page.getByRole("dialog")
	await expect(menu.getByRole("status")).toHaveText("Subtasks in other modes ask for approval")
	await expect(menu.getByRole("button", { name: "Manage cross-mode approval" })).toBeVisible()
	await expect(menu).toHaveScreenshot("auto-approve-dropdown-cross-mode-320.png")
})
