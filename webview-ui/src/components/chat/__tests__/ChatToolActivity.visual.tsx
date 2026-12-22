import { expect, test } from "../../../../playwright/coverage-fixture"
import { mountedStory } from "../../../../playwright/mounted-story"
import { applyVisualTheme, visualThemes } from "../../../../playwright/themes"

for (const theme of visualThemes) {
	test(`renders tool activity in the VS Code ${theme.name} theme`, async ({ mount, page }) => {
		const component = mountedStory(await mount("chat-tool-activity"))
		await applyVisualTheme(page, theme)
		const story = component.getByTestId("chat-text-area-story")
		const ring = story.getByTestId("active-tool").locator("vscode-progress-ring")
		const icon = story.getByTestId("inactive-tool").locator("svg").first()
		for (const indicator of [ring, icon]) {
			await expect(indicator).toHaveCSS("width", "16px")
			await expect(indicator).toHaveCSS("height", "16px")
		}
		// Freeze the ring halfway through its animation, when the arc is visible.
		await ring.locator('[part="indeterminate-indicator-1"]').evaluate((arc) => {
			const spin = arc.getAnimations().find((animation) => animation instanceof CSSAnimation)
			if (!spin?.effect) throw new Error("Expected the progress ring to animate")
			spin.pause()
			spin.currentTime = Number(spin.effect.getTiming().duration) / 2
		})
		await expect(story).toHaveScreenshot(`chat-tool-activity-${theme.name}.png`, {
			animations: "allow",
		})
	})
}
