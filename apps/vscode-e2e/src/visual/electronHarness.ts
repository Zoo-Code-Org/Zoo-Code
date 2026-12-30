import fs from "fs/promises"
import { readFileSync } from "fs"
import { createServer, request, type Server } from "node:http"
import os from "os"
import path from "path"

import { LLMock } from "@copilotkit/aimock"
import { _electron, expect, type ElectronApplication, type Page, type TestInfo } from "@playwright/test"
import { glob } from "glob"

const packageRoot = path.resolve(__dirname, "../..")
const repositoryRoot = path.resolve(packageRoot, "../..")
export const extensionDevelopmentPath = process.env.ROO_CODE_E2E_EXTENSION_PATH ?? path.join(repositoryRoot, "src")
const extensionTestsPath = path.join(packageRoot, "out", "visual", "sceneController")
const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
	devDependencies: Record<string, string>
}
export const vscodeVersion = packageJson.devDependencies["@types/vscode"]

const CHAT_PROMPT = "electron-visual-smoke: render a deterministic completion"
export const CHAT_RESULT = "Electron visual smoke response rendered inside the real VS Code webview."
export const LM_STUDIO_ALIAS = "custom-lm-studio-instance"

export interface VisualScenario {
	name: string
	scene: "welcome" | "chat"
	themeId: "Default Dark Modern" | "Default High Contrast"
	landmark: string
	webviewSnapshot?: string
	startMock?: boolean
	lmStudioModelId?: string
	zooPass?: { url: string; prompt: string }
}

interface RunningScene {
	app: ElectronApplication
	donePath: string
	logPath: string
	mock?: InstanceType<typeof LLMock>
	lmStudioServer?: Server
	page: Page
	temporaryRoot: string
	userDataPath: string
	taskIds: string[]
}

async function waitForJson(
	filePath: string,
): Promise<{ landmark: string; scene: string; themeId: string; taskIds: string[] }> {
	const deadline = Date.now() + 90_000
	while (Date.now() < deadline) {
		try {
			return JSON.parse(await fs.readFile(filePath, "utf8")) as {
				landmark: string
				scene: string
				themeId: string
				taskIds: string[]
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
	}
	throw new Error(`Timed out waiting for Electron visual readiness file: ${filePath}`)
}

async function attachLogs(userDataPath: string, logPath: string, testInfo: TestInfo) {
	const sceneLog = await fs.readFile(logPath, "utf8").catch(() => "")
	if (sceneLog) await testInfo.attach("scene.log", { body: sceneLog, contentType: "text/plain" })

	for (const pattern of ["logs/**/exthost.log", "logs/**/renderer.log", "logs/**/*Zoo-Code.log"]) {
		const logs = await glob(pattern, { cwd: userDataPath })
		const latest = logs.at(-1)
		if (!latest) continue
		const contents = await fs.readFile(path.join(userDataPath, latest), "utf8").catch(() => "")
		if (contents) await testInfo.attach(path.basename(latest), { body: contents, contentType: "text/plain" })
	}
}

async function stopTracing(app: ElectronApplication, testInfo: TestInfo) {
	await app
		.context()
		.tracing.stop({ path: testInfo.outputPath("trace.zip") })
		.catch(() => undefined)
}

// Serve a native catalog and let aimock stream the OpenAI-compatible chat fixture.
function createLmStudioServer(aimockUrl: string): Server {
	return createServer((incoming, outgoing) => {
		if (incoming.method === "GET" && incoming.url === "/api/v1/models") {
			outgoing.writeHead(200, { "Content-Type": "application/json" }).end(
				JSON.stringify({
					models: [
						{
							type: "llm",
							key: "catalog-model",
							max_context_length: 32768,
							loaded_instances: [{ id: LM_STUDIO_ALIAS, config: { context_length: 8192 } }],
						},
					],
				}),
			)
			return
		}
		if (incoming.method !== "POST" || incoming.url !== "/v1/chat/completions") {
			outgoing.writeHead(404).end()
			return
		}

		const upstream = request(
			new URL(incoming.url, aimockUrl),
			{ method: incoming.method, headers: incoming.headers },
			(response) => {
				outgoing.writeHead(response.statusCode ?? 502, response.headers)
				response.pipe(outgoing)
			},
		)
		upstream.on("error", () => outgoing.destroy())
		outgoing.on("close", () => upstream.destroy())
		incoming.pipe(upstream)
	})
}

async function stopLmStudioServer(server?: Server): Promise<void> {
	if (!server?.listening) return
	const closed = new Promise<void>((resolve) => server.close(() => resolve()))
	server.closeAllConnections()
	await closed
}

export async function startScene(
	vscodeExecutablePath: string,
	scenario: VisualScenario,
	testInfo: TestInfo,
): Promise<RunningScene> {
	const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-code-electron-visual-"))
	const workspacePath = path.join(temporaryRoot, "workspace")
	const userDataPath = path.join(temporaryRoot, "user-data")
	const extensionsPath = path.join(temporaryRoot, "extensions")
	const readyPath = path.join(temporaryRoot, "ready.json")
	const donePath = path.join(temporaryRoot, "done")
	const logPath = path.join(temporaryRoot, "scene.log")

	let app: ElectronApplication | undefined
	let mock: InstanceType<typeof LLMock> | undefined
	let lmStudioServer: Server | undefined
	let lmStudioUrl: string | undefined
	let page: Page | undefined
	try {
		// Settle all directory operations before failure cleanup removes their parent.
		const directories = await Promise.allSettled([
			fs.mkdir(workspacePath),
			fs.mkdir(userDataPath),
			fs.mkdir(extensionsPath),
		])
		for (const result of directories) {
			if (result.status === "rejected") throw result.reason
		}
		if (scenario.startMock || scenario.lmStudioModelId) {
			mock = new LLMock({ port: 0 })
			mock.addFixture({
				match: {
					userMessage: CHAT_PROMPT,
					...(scenario.lmStudioModelId && { model: scenario.lmStudioModelId }),
				},
				response: {
					toolCalls: [
						{
							name: "attempt_completion",
							arguments: JSON.stringify({ result: CHAT_RESULT }),
							id: "call_electron_visual_completion",
						},
					],
				},
			})
			await mock.start()
			if (scenario.lmStudioModelId) {
				const server = createLmStudioServer(mock.url)
				lmStudioServer = server
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject)
					server.listen(0, "127.0.0.1", resolve)
				})
				const address = server.address()
				if (!address || typeof address === "string") throw new Error("LM Studio fixture has no TCP address")
				lmStudioUrl = `http://127.0.0.1:${address.port}`
			}
		}

		app = await _electron.launch({
			executablePath: vscodeExecutablePath,
			args: [
				workspacePath,
				`--extensionDevelopmentPath=${extensionDevelopmentPath}`,
				`--extensionTestsPath=${extensionTestsPath}`,
				`--user-data-dir=${userDataPath}`,
				`--extensions-dir=${extensionsPath}`,
				"--disable-workspace-trust",
				"--skip-welcome",
				"--skip-release-notes",
				"--disable-updates",
				"--disable-gpu",
				"--force-device-scale-factor=1",
			],
			env: {
				...process.env,
				AIMOCK_URL: mock?.url ?? "",
				ROO_CODE_VISUAL_LM_STUDIO_URL: lmStudioUrl ?? "",
				ROO_CODE_VISUAL_LM_STUDIO_MODEL: scenario.lmStudioModelId ?? "",
				...(scenario.zooPass && {
					ZOO_CODE_BASE_URL: scenario.zooPass.url,
					ROO_CODE_VISUAL_ZOO_PASS_PROMPT: scenario.zooPass.prompt,
				}),
				ROO_CODE_VISUAL_CHAT_PROMPT: CHAT_PROMPT,
				ROO_CODE_VISUAL_CHAT_RESULT: CHAT_RESULT,
				ROO_CODE_VISUAL_DONE_PATH: donePath,
				ROO_CODE_VISUAL_LOG_PATH: logPath,
				ROO_CODE_VISUAL_READY_PATH: readyPath,
				ROO_CODE_VISUAL_SCENE: scenario.scene,
				ROO_CODE_VISUAL_THEME: scenario.themeId,
				ROO_CODE_THEME_FIXTURE_PROBE: "1",
			},
			locale: "en-US",
			timeout: 60_000,
			timezoneId: "UTC",
		})
		await app.context().tracing.start({ screenshots: true, snapshots: true, sources: true })
		page = await app.firstWindow({ timeout: 60_000 })
		await app.evaluate(({ BrowserWindow }) => {
			const window = BrowserWindow.getAllWindows()[0]
			window?.setBounds({ x: 0, y: 0, width: 1200, height: 800 })
			window?.focus()
		})
		const ready = await waitForJson(readyPath)
		expect(ready).toMatchObject({ landmark: scenario.landmark, scene: scenario.scene, themeId: scenario.themeId })
		return {
			app,
			donePath,
			logPath,
			mock,
			lmStudioServer,
			page,
			temporaryRoot,
			userDataPath,
			taskIds: ready.taskIds,
		}
	} catch (error) {
		if (page) await page.screenshot({ path: testInfo.outputPath("workbench.png") }).catch(() => undefined)
		await attachLogs(userDataPath, logPath, testInfo).catch(() => undefined)
		await fs.writeFile(donePath, "done\n", "utf8").catch(() => undefined)
		if (app) await stopTracing(app, testInfo)
		await app?.close().catch(() => undefined)
		await stopLmStudioServer(lmStudioServer)
		await mock?.stop().catch(() => undefined)
		await fs.rm(temporaryRoot, { recursive: true, force: true })
		if (error instanceof Error) throw error
		throw new Error(String(error))
	}
}

export async function attachFailureArtifacts(scene: RunningScene, testInfo: TestInfo) {
	await scene.page.screenshot({ path: testInfo.outputPath("workbench.png") }).catch(() => undefined)
	await attachLogs(scene.userDataPath, scene.logPath, testInfo)
}

export async function stopScene(scene: RunningScene, testInfo: TestInfo) {
	await fs.writeFile(scene.donePath, "done\n", "utf8").catch(() => undefined)
	await stopTracing(scene.app, testInfo)
	await scene.app.close().catch(() => undefined)
	await stopLmStudioServer(scene.lmStudioServer)
	await scene.mock?.stop().catch(() => undefined)
	await fs.rm(scene.temporaryRoot, { recursive: true, force: true })
}
