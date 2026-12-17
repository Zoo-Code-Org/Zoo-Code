import { expect, test } from "../../../../playwright/coverage-fixture"
import { collectBoundedLayoutFailures, expectBoundedLayout } from "../../../../playwright/layout-contracts"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

// The details metadata embeds the current time, so freeze the browser clock
// before mounting to keep the screenshot byte-stable across runs.
const ERROR_ROW_STORY_NOW = new Date("2026-06-01T12:00:00Z").getTime()

for (const theme of visualThemes) {
	test(`renders the ErrorRow details dialog in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		await page.clock.setFixedTime(new Date(ERROR_ROW_STORY_NOW))
		const component = mountedStory(await mount("error-row-details"))
		await applyVisualTheme(page, theme)

		await component.getByRole("button", { name: "Error Details" }).click()
		const dialog = page.getByRole("dialog")
		await expect(dialog).toBeVisible()
		// The diagnostics button is the footer control that must stay on screen.
		await expect(dialog.getByRole("button", { name: "Get detailed error info" })).toBeVisible()

		await expect(dialog).toHaveScreenshot(`error-row-details-${theme.name}.png`)
	})
}

// Issue #3065: the dialog must stay inside the window at the narrow reflow
// width and at the short default window height, keeping the footer controls
// (including the diagnostics button) and the close control on screen.

test("keeps the ErrorRow details dialog and footer controls inside a short window", async ({ mount, page }) => {
	await page.clock.setFixedTime(new Date(ERROR_ROW_STORY_NOW))
	const component = mountedStory(await mount("error-row-details"))
	await applyVisualTheme(page, visualThemes[0])

	await page.setViewportSize({ width: 520, height: 360 })
	await component.getByRole("button", { name: "Error Details" }).click()
	const dialog = page.getByRole("dialog")
	await expect(dialog).toBeVisible()

	await expect.poll(() => dialog.evaluate(collectBoundedLayoutFailures)).toEqual([])

	const containment = await dialog.evaluate((element) => {
		const dialogRect = element.getBoundingClientRect()
		const viewportWidth = document.documentElement.clientWidth
		const viewportHeight = window.innerHeight
		const controls = Array.from(element.querySelectorAll<HTMLElement>("button")).filter(
			(control) => control.getClientRects().length > 0,
		)
		return {
			dialogInsideViewport:
				dialogRect.left >= 0 &&
				dialogRect.right <= viewportWidth &&
				dialogRect.top >= 0 &&
				dialogRect.bottom <= viewportHeight,
			controlsContained: controls.every((control) => {
				const rect = control.getBoundingClientRect()
				return (
					rect.left >= dialogRect.left &&
					rect.right <= dialogRect.right &&
					rect.top >= dialogRect.top &&
					rect.bottom <= dialogRect.bottom
				)
			}),
			controlsInsideViewport: controls.every((control) => {
				const rect = control.getBoundingClientRect()
				return rect.left >= 0 && rect.right <= viewportWidth && rect.top >= 0 && rect.bottom <= viewportHeight
			}),
			controlCount: controls.length,
		}
	})
	expect(containment.dialogInsideViewport).toBe(true)
	expect(containment.controlsContained).toBe(true)
	expect(containment.controlsInsideViewport).toBe(true)
	expect(containment.controlCount).toBeGreaterThan(0)
})

test("keeps the ErrorRow details dialog and controls inside the 320px reflow width with WCAG text spacing", async ({
	mount,
	page,
}) => {
	await page.clock.setFixedTime(new Date(ERROR_ROW_STORY_NOW))
	const component = mountedStory(await mount("error-row-details"))
	await applyVisualTheme(page, visualThemes[0])

	await component.getByRole("button", { name: "Error Details" }).click()
	const dialog = page.getByRole("dialog")
	await expect(dialog).toBeVisible()

	// The dialog is portaled to <body>, so pass its scope so the WCAG
	// text-spacing overrides cover it (not just #root) before the reflow check.
	// Verify focused-control visibility for both the footer diagnostics button
	// and the close control.
	const footerControl = dialog.getByRole("button", { name: "Get detailed error info" })
	const closeControl = dialog.getByRole("button", { name: "Close" })
	await expectBoundedLayout(page, dialog, { focusedControl: footerControl, scope: "[role='dialog']" })
	await expectBoundedLayout(page, dialog, { focusedControl: closeControl, scope: "[role='dialog']" })
})
