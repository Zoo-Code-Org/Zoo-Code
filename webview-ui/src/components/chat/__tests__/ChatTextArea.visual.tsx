import { expect, test } from "../../../../playwright/coverage-fixture"
import { expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

test("keeps reasoning artwork loaded, hover-scoped, and motion-safe in the browser", async ({ mount, page }) => {
	await page.emulateMedia({ reducedMotion: "no-preference" })
	const failedAssets: string[] = []
	const loadedAssets = new Set<string>()
	page.on("response", (response) => {
		if (response.request().resourceType() !== "image" || !/reasoning-effort\/.*\.(png|gif)/.test(response.url()))
			return
		if (response.ok()) loadedAssets.add(response.url())
		else failedAssets.push(`${response.status()} ${response.url()}`)
	})
	let releaseAnimations = () => {}
	const animationsReleased = new Promise<void>((resolve) => {
		releaseAnimations = resolve
	})
	await page.route(/reasoning-effort\/.*\.gif/, async (route) => {
		// Vite also serves module imports at these paths; delay only image bytes.
		if (route.request().resourceType() === "image") await animationsReleased
		await route.continue()
	})
	const component = mountedStory(await mount("chat-text-area-reasoning-effort", { override: "max" }))
	await page.evaluate(() => Object.assign(globalThis, { z: undefined }))
	const trigger = component.getByTestId("reasoning-effort-selector-trigger")
	const triggerIcon = trigger.getByTestId("reasoning-effort-icon-max")
	await expect(triggerIcon).toHaveJSProperty("naturalWidth", 128)
	await expect(triggerIcon).toHaveCSS("width", "20px")
	await expect(triggerIcon).toHaveCSS("height", "20px")
	const triggerBox = await trigger.boundingBox()
	const iconBox = await triggerIcon.boundingBox()
	await trigger.hover()
	await expect(triggerIcon).toHaveAttribute("data-animated", "false")
	await expect(triggerIcon).toHaveAttribute("src", /mandrill\.png/)
	releaseAnimations()
	await expect(triggerIcon).toHaveAttribute("data-animated", "true")
	await expect(triggerIcon).toHaveAttribute("src", /mandrill\.gif/)
	await expect(triggerIcon).toHaveJSProperty("naturalWidth", 128)
	const frame = async () => (await triggerIcon.screenshot({ animations: "allow" })).toString("base64")
	const firstFrame = await frame()
	await expect.poll(frame, { intervals: [80, 120, 160] }).not.toBe(firstFrame)
	expect(await trigger.boundingBox()).toEqual(triggerBox)
	expect(await triggerIcon.boundingBox()).toEqual(iconBox)
	await page.mouse.move(0, 0)
	await expect(triggerIcon).toHaveAttribute("src", /mandrill\.png/, { timeout: 250 })
	await page.setViewportSize({ width: 520, height: 560 })
	await trigger.click()
	await page.getByRole("dialog").evaluate(async (dialog) => {
		await Promise.all(dialog.getAnimations({ subtree: true }).map((animation) => animation.finished))
	})
	await page.mouse.move(0, 0)
	for (const value of ["default", "low", "medium", "high", "xhigh", "max"]) {
		const row = page.getByTestId(`reasoning-effort-item-${value}`)
		const icon = row.getByTestId(`reasoning-effort-icon-${value}`)
		await expect(icon).toHaveJSProperty("naturalWidth", 128)
		await expect(icon).toHaveCSS("width", "24px")
		await expect(icon).toHaveCSS("height", "24px")
		const rowBox = await row.boundingBox()
		const rowIconBox = await icon.boundingBox()
		await row.locator(".truncate").hover()
		await expect(icon).toHaveAttribute("data-animated", value === "default" ? "false" : "true")
		await expect(page.locator('[data-animated="true"]')).toHaveCount(value === "default" ? 0 : 1)
		expect(await row.boundingBox()).toEqual(rowBox)
		expect(await icon.boundingBox()).toEqual(rowIconBox)
		await page.mouse.move(0, 0)
		await expect(icon).toHaveAttribute("src", /\.png/, { timeout: 250 })
	}
	const maxIcon = page.getByTestId("reasoning-effort-item-max").getByTestId("reasoning-effort-icon-max")
	await page.getByTestId("reasoning-effort-item-max").hover()
	await expect(maxIcon).toHaveAttribute("data-animated", "true")
	await page.emulateMedia({ reducedMotion: "reduce" })
	await expect(maxIcon).toHaveAttribute("src", /mandrill\.png/)
	await expect(page.locator('[data-animated="true"]')).toHaveCount(0)
	await page.getByTestId("reasoning-effort-item-low").hover()
	await expect(page.locator('[data-animated="true"]')).toHaveCount(0)
	await expect.poll(() => loadedAssets.size).toBe(11)
	expect(failedAssets).toEqual([])
	console.log(
		"Reasoning artwork browser evidence: 11 assets loaded; GIF frames change; 20/24px; no hover shift; row-only hover; PNG on leave within 250ms; Default static; live reduced motion static",
	)
})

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
