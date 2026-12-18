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

	// The details area is an independently scrollable region. At the short
	// window height its long error body overflows, so the area must expose
	// scrolling to the user rather than clipping the final error line.
	const detailsArea = dialog.locator("pre").first().locator("xpath=..")
	const scrollability = await detailsArea.evaluate((scrollable) => {
		const style = getComputedStyle(scrollable)
		return {
			overflowY: style.overflowY,
			overflows: scrollable.scrollHeight > scrollable.clientHeight,
		}
	})
	expect(["auto", "scroll"]).toContain(scrollability.overflowY)
	expect(scrollability.overflows).toBe(true)

	// Scroll with the mouse wheel (a real user gesture, not a scripted
	// scrollTop set). The wheel scroll settles asynchronously, so retry the
	// reachability check until the final error line lands in the visible area.
	await detailsArea.hover()
	await page.mouse.wheel(0, 10000)
	await expect
		.poll(() =>
			detailsArea.evaluate((scrollable) => {
				const pre = scrollable.querySelector("pre")
				if (!pre) return false
				const range = document.createRange()
				range.selectNodeContents(pre)
				const lines = Array.from(range.getClientRects())
				const lastLine = lines[lines.length - 1]
				if (!lastLine) return false
				const containerRect = scrollable.getBoundingClientRect()
				return lastLine.bottom <= containerRect.bottom + 1 && lastLine.top >= containerRect.top - 1
			}),
		)
		.toBe(true)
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

test("keeps a 1rem margin on each side until the ErrorRow dialog reaches 42rem", async ({ mount, page }) => {
	const component = mountedStory(await mount("error-row-details"))
	await applyVisualTheme(page, visualThemes[0])
	await component.getByRole("button", { name: "Error Details" }).click()
	const dialog = page.getByRole("dialog")
	await expect(dialog).toBeVisible()

	for (const width of [320, 639, 640, 672, 700, 800]) {
		await page.setViewportSize({ width, height: 480 })
		const { left, right, rem } = await dialog.evaluate(async (element) => {
			await Promise.all(element.getAnimations().map((animation) => animation.finished))
			const rect = element.getBoundingClientRect()
			return {
				left: rect.left,
				right: window.innerWidth - rect.right,
				rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
			}
		})
		const margin = Math.max(rem, (width - 42 * rem) / 2)
		expect(left, `Left margin at ${width}px`).toBeCloseTo(margin, 1)
		expect(right, `Right margin at ${width}px`).toBeCloseTo(margin, 1)
	}
})

test("truncates long labels on both error dialog footer buttons at 320px", async ({ mount, page }) => {
	await page.setViewportSize({ width: 320, height: 480 })
	const component = mountedStory(await mount("error-row-details"))
	await applyVisualTheme(page, visualThemes[0])
	await component.getByRole("button", { name: "Error Details" }).click()
	const dialog = page.getByRole("dialog")
	const footer = dialog.locator('[data-slot="dialog-footer"]')

	for (const name of ["Copy basic error info", "Get detailed error info"]) {
		const button = footer.getByRole("button", { name })
		const label = button.locator("span")
		// Keep the original name as a prefix to simulate a longer translation.
		await label.evaluate((element) => {
			element.textContent += " for the current request and all related provider responses"
		})

		await expect(label).toHaveCSS("text-overflow", "ellipsis")
		await expect(label).toHaveCSS("overflow-x", "hidden")
		await expect(label).toHaveCSS("white-space", "nowrap")
		const { clientWidth, scrollWidth } = await label.evaluate((element) => ({
			clientWidth: element.clientWidth,
			scrollWidth: element.scrollWidth,
		}))
		expect(clientWidth, name).toBeGreaterThan(0)
		expect(scrollWidth, name).toBeGreaterThan(clientWidth)
		expect(await button.evaluate((element) => element.scrollWidth <= element.clientWidth), name).toBe(true)
	}
	expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
})
