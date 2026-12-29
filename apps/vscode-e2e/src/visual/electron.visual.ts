import { createServer } from "node:http"

import { downloadAndUnzipVSCode } from "@vscode/test-electron"
import { expect, test } from "@playwright/test"

import {
	attachFailureArtifacts,
	CHAT_RESULT,
	extensionDevelopmentPath,
	LM_STUDIO_ALIAS,
	startScene,
	stopScene,
	vscodeVersion,
	type VisualScenario,
} from "./electronHarness"

const scenarios: VisualScenario[] = [
	{
		name: "welcome-dark",
		scene: "welcome",
		themeId: "Default Dark Modern",
		landmark: "Welcome to Zoo Code!",
		webviewSnapshot: "electron-welcome-dark-webview.png",
	},
	{
		name: "welcome-high-contrast",
		scene: "welcome",
		themeId: "Default High Contrast",
		landmark: "Welcome to Zoo Code!",
	},
	{
		name: "chat-dark",
		scene: "chat",
		themeId: "Default Dark Modern",
		landmark: CHAT_RESULT,
		startMock: true,
	},
]

test.describe.configure({ mode: "serial" })

let vscodeExecutablePath: string
test.beforeAll(async () => {
	vscodeExecutablePath = await downloadAndUnzipVSCode({ version: vscodeVersion, extensionDevelopmentPath })
})

for (const scenario of scenarios) {
	test(`renders ${scenario.name} in the real VS Code Extension Host`, async ({
		browserName: _browserName,
	}, testInfo) => {
		const running = await startScene(vscodeExecutablePath, scenario, testInfo)
		try {
			await running.page.mouse.move(900, 400)
			await expect
				.poll(() =>
					running.page
						.frames()
						.some((frame) => frame.url().includes("extensionId=ZooCodeOrganization.zoo-code")),
				)
				.toBe(true)
			const parentFrame = running.page
				.frames()
				.find((frame) => frame.url().includes("extensionId=ZooCodeOrganization.zoo-code"))
			const contentFrame = parentFrame?.childFrames().find((frame) => frame.url().includes("/fake.html"))
			if (!contentFrame) throw new Error("Zoo Code webview content frame not found")
			await contentFrame
				.getByText(scenario.landmark, { exact: false })
				.waitFor({ state: "visible", timeout: 60_000 })
			await contentFrame.evaluate(() => {
				if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
			})
			await expect.poll(() => contentFrame.evaluate(() => document.activeElement === document.body)).toBe(true)
			await contentFrame.evaluate(() => document.fonts.ready)

			// The selected model's metadata resolves asynchronously: router models
			// arrive over the extension-host message channel after the webview
			// launches. Until they land, the context-window readout renders the `1`
			// fallback (see TaskHeader's `model?.contextWindow || 1`)
			//  Wait for a resolved context window so the screenshot is deterministic.
			if (scenario.scene === "chat") {
				await expect(contentFrame.locator('[data-testid="context-window-size"]')).not.toHaveText("1", {
					timeout: 60_000,
				})
			}

			const sidebar = running.page.locator(".part.sidebar")
			await expect(sidebar).toBeVisible()

			// Mask the dynamic token counter so system-prompt changes that alter
			// token counts do not cause pixel diffs when layout is unchanged.
			const webviewFrame = running.page.frameLocator('iframe[src*="extensionId=ZooCodeOrganization.zoo-code"]')
			const tokenCountMask = webviewFrame
				.frameLocator("iframe")
				.locator('[data-testid="context-tokens-count"],[data-testid="context-window-size"]')
			// The time under each message is the real send time, so it changes on every run, and so does the length
			// of its text ("Today 9:05 AM" and "Yesterday 12:36 PM" are not equally long). A mask covers the
			// element's box, so that box needs a fixed size as well: without it the masked area differs between
			// runs, in width and, when the text wraps onto a second line, in height.
			await contentFrame.evaluate(() => {
				document.querySelectorAll<HTMLElement>('[data-testid="message-timestamp"]').forEach((time) => {
					time.style.setProperty("width", "160px", "important")
					time.style.setProperty("white-space", "nowrap", "important")
					time.style.setProperty("overflow", "hidden", "important")
				})
			})
			// Mask it, as the token counters above, and keep the rest of the scene byte-stable.
			const messageTimeMask = webviewFrame.frameLocator("iframe").locator('[data-testid="message-timestamp"]')
			await expect(sidebar).toHaveScreenshot(`electron-${scenario.name}-sidebar.png`, {
				mask: [tokenCountMask, messageTimeMask],
			})

			if (scenario.webviewSnapshot) {
				const webview = running.page.locator('iframe[src*="extensionId=ZooCodeOrganization.zoo-code"]')
				await expect(webview).toHaveCount(1)
				await expect(webview).toHaveScreenshot(scenario.webviewSnapshot)
			}
		} catch (error) {
			await attachFailureArtifacts(running, testInfo)
			throw error
		} finally {
			await stopScene(running, testInfo)
		}
	})
}

for (const { modelId, expectsReselect } of [
	{ modelId: LM_STUDIO_ALIAS, expectsReselect: false },
	{ modelId: "unknown-lm-studio-model", expectsReselect: true },
]) {
	test(`handles the saved LM Studio selection ${modelId} in the real VS Code Extension Host`, async ({
		browserName: _browserName,
	}, testInfo) => {
		const scenario: VisualScenario = {
			name: modelId,
			scene: "chat",
			themeId: "Default Dark Modern",
			landmark: CHAT_RESULT,
			lmStudioModelId: modelId,
		}
		const running = await startScene(vscodeExecutablePath, scenario, testInfo)
		try {
			const reselect = running.page.getByText(
				"LM Studio could not find the selected model. Reselect a model in the LM Studio provider settings.",
				{ exact: true },
			)
			if (expectsReselect) {
				await expect(reselect).toBeVisible()
			} else {
				const chat = running.page
					.frameLocator('iframe[src*="extensionId=ZooCodeOrganization.zoo-code"]')
					.frameLocator("iframe")
				await expect(chat.getByText(CHAT_RESULT, { exact: false })).toBeVisible()
				await expect(chat.getByTestId("context-window-size")).toHaveText("8.2k")
				await expect(reselect).toHaveCount(0)
			}
		} catch (error) {
			await attachFailureArtifacts(running, testInfo)
			throw error
		} finally {
			await stopScene(running, testInfo)
		}
	})
}

test("releases the Zoo Pass request slot when the webview stops a stalled task", async ({
	browserName: _browserName,
}, testInfo) => {
	const stalledPrompt = "Zoo Pass slot smoke: stall the first task"
	const nextPrompt = "Zoo Pass slot smoke: complete the next task"
	const result = "The next Zoo Pass task completed."
	let stalled = false
	let disconnected = false
	const server = createServer((req, res) => {
		if (req.method === "GET" && req.url === "/api/zoo-pass/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ object: "list", data: [] }))
			return
		}
		if (req.method !== "POST" || req.url !== "/api/zoo-pass/v1/chat/completions") {
			res.writeHead(404).end()
			return
		}
		req.setEncoding("utf8")
		let body = ""
		req.on("data", (chunk: string) => (body += chunk))
		req.on("end", () => {
			if (body.includes(stalledPrompt)) {
				res.on("close", () => (disconnected = true))
				res.writeHead(200, { "Content-Type": "text/event-stream" })
				res.write('data: {"choices":[{"delta":{"content":"Request is still running"}}]}\n\n')
				stalled = true
				return
			}
			if (!body.includes(nextPrompt) || !disconnected) {
				res.writeHead(409).end()
				return
			}
			const toolCall = {
				index: 0,
				id: "slot_smoke_complete",
				type: "function",
				function: {
					name: "attempt_completion",
					arguments: JSON.stringify({ result }),
				},
			}
			const chunk = { choices: [{ delta: { tool_calls: [toolCall] }, finish_reason: "tool_calls" }] }
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
				`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
			)
		})
	})
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject)
			server.listen(0, "127.0.0.1", resolve)
		})
		const address = server.address()
		if (!address || typeof address === "string") throw new Error("Zoo Pass fixture has no TCP address")
		const running = await startScene(
			vscodeExecutablePath,
			{
				name: "zoo-pass-request-slot",
				scene: "chat",
				themeId: "Default Dark Modern",
				landmark: stalledPrompt,
				zooPass: { url: `http://127.0.0.1:${address.port}`, prompt: stalledPrompt },
			},
			testInfo,
		)
		try {
			const chat = running.page
				.frameLocator('iframe[src*="extensionId=ZooCodeOrganization.zoo-code"]')
				.frameLocator("iframe")
			await expect.poll(() => stalled, { timeout: 15_000 }).toBe(true)
			await chat.getByRole("button", { name: "Stop", exact: true }).click({ timeout: 15_000 })
			await expect.poll(() => disconnected, { timeout: 10_000 }).toBe(true)
			await running.page.getByRole("button", { name: "New Task", exact: true }).click({ timeout: 10_000 })
			const input = chat.getByRole("textbox", { name: "Type your task here..." })
			await input.fill(nextPrompt, { timeout: 10_000 })
			await input.press("Enter")
			await expect(chat.getByText(result, { exact: true })).toBeVisible({ timeout: 15_000 })
		} catch (error) {
			await attachFailureArtifacts(running, testInfo)
			throw error
		} finally {
			await stopScene(running, testInfo)
		}
	} finally {
		if (server.listening) {
			const closed = new Promise<void>((resolve) => server.close(() => resolve()))
			server.closeAllConnections()
			await closed
		}
	}
})
