import { expect, test } from "../../../../../playwright/coverage-fixture"
import { applyVisualTheme, visualThemes } from "../../../../../playwright/themes"

for (const theme of visualThemes.filter(({ name }) => name === "dark" || name === "light")) {
	test(`renders the Ergo ARN consent error in the VS Code ${theme.name} theme`, async ({ page }) => {
		await page.goto("/")
		await page.waitForFunction(() => typeof window.mount === "function")
		await page.evaluate(() => window.mount({ story: "bedrock-ergo-settings" }))
		const component = page.locator("[data-playwright-mounted]")
		await applyVisualTheme(page, theme)
		await expect(component.getByTestId("api-error-message")).toContainText("Amazon Ergo 1.0 requires")
		await expect(
			component.getByText("Use Global inference (auto-select optimal AWS Region)", { exact: true }),
		).toBeVisible()
		await page.evaluate(async () => {
			await document.fonts.ready
			await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
		})
		await expect(component).toHaveScreenshot(`bedrock-ergo-consent-${theme.name}.png`)
	})
}
