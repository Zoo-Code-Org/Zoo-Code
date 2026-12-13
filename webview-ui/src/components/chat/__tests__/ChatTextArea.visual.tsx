import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders the production chat composer in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("chat-text-area"))
		await applyVisualTheme(page, theme)
		// The full provider bundle leaves a bare Zod reference after gallery tree-shaking.
		await page.evaluate(() => Object.assign(globalThis, { z: undefined }))
		const story = component.getByTestId("chat-text-area-story")
		const editor = story.getByRole("textbox")
		await expect(editor).toBeVisible()
		await expect(story).toHaveScreenshot(`chat-composer-resting-${theme.name}.png`)

		await editor.focus()
		await expect(editor).toBeFocused()
		await expect(story).toHaveScreenshot(`chat-composer-focus-${theme.name}.png`)
		await expectBoundedLayout(page, story, {
			actionRows: [story.locator(".flex.items-center.gap-2").last()],
			focusedControl: editor,
		})
	})

	test(`renders the reasoning-effort switcher in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		await page.emulateMedia({ reducedMotion: "reduce" })
		const component = mountedStory(await mount("chat-text-area-reasoning-effort", { override: "max" }))
		await applyVisualTheme(page, theme)
		await page.evaluate(() => Object.assign(globalThis, { z: undefined }))
		const story = component.getByTestId("chat-text-area-story")
		const editor = story.getByRole("textbox")
		const trigger = story.getByTestId("reasoning-effort-selector-trigger")
		const triggerIcon = trigger.getByTestId("reasoning-effort-icon-max")
		await expect(editor).toBeVisible()
		await expect(trigger).toBeVisible()
		await trigger.hover()
		await expect(triggerIcon).toHaveAttribute("data-animated", "false")
		await page.mouse.move(0, 0)
		await expect(story).toHaveScreenshot(`chat-composer-reasoning-resting-${theme.name}.png`)

		await page.setViewportSize({ width: 520, height: 560 })
		await trigger.click()
		// The popover portals into #roo-portal on document.body, outside the story subtree.
		const defaultItem = page.getByTestId("reasoning-effort-item-default")
		const lowItem = page.getByTestId("reasoning-effort-item-low")
		const highItem = page.getByTestId("reasoning-effort-item-high")
		const maxItem = page.getByTestId("reasoning-effort-item-max")
		await expect(defaultItem).toBeVisible()
		await expect(highItem).toBeVisible()
		await expect(maxItem).toContainText("Mandrill")
		await expect(page).toHaveScreenshot(`chat-composer-reasoning-menu-${theme.name}.png`)

		await defaultItem.focus()
		await page.keyboard.press("Tab")
		await expect(lowItem).toBeFocused()
		await page.keyboard.press("Enter")
		await expect(defaultItem).toBeHidden()
		await expect(trigger).toBeFocused()
	})
}
