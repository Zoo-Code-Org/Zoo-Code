import fs from "fs/promises"
import { createHash } from "crypto"
import { safeWriteJson } from "./safeJson"
import { assertReplayRuntimeIdentity } from "./runtimeIdentity"
import { sampleHeap } from "./sampling"
import { replayEnvironment } from "./environment"
import { closeSync, openSync, readFileSync, writeSync } from "fs"
import os from "os"
import path from "path"
import { LLMock } from "@copilotkit/aimock"
import { downloadAndUnzipVSCode } from "@vscode/test-electron"
import { _electron, expect, test, type CDPSession, type ElectronApplication, type Frame } from "@playwright/test"
import { createTranscript, LARGE_TASK_MARKER, SMALL_TASK_MARKER, type Workload } from "./workload"

const samplingEnabled = process.env.ZOO_PERFORMANCE_SAMPLING !== "0"
const performanceMode = process.env.ZOO_PERFORMANCE_REPLAY === "1"
const packageRoot = path.resolve(__dirname, "../..")
const results = process.env.HEAP_BENCHMARK_DIR ?? path.join(packageRoot, "heap-results")
const packageJson = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
	devDependencies: Record<string, string>
}

async function waitForFile(file: string): Promise<void> {
	await expect
		.poll(
			() =>
				fs.access(file).then(
					() => true,
					() => false,
				),
			{ timeout: 120_000 },
		)
		.toBe(true)
}

async function capture(client: CDPSession, file: string) {
	await client.send("HeapProfiler.collectGarbage")
	const usage = await client.send("Runtime.getHeapUsage")
	const descriptor = openSync(file, "w")
	const receive = ({ chunk }: { chunk: string }) => {
		writeSync(descriptor, chunk)
	}
	client.on("HeapProfiler.addHeapSnapshotChunk", receive)
	try {
		await client.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false })
	} finally {
		client.off("HeapProfiler.addHeapSnapshotChunk", receive)
		closeSync(descriptor)
	}
	return usage
}

for (const workload of ["repeated", "unique"] satisfies Workload[]) {
	test(`webview retained heap: ${workload} tool outputs`, async () => {
		const testInfo = test.info()
		const buildIdentity = performanceMode
			? createHash("sha256")
					.update(await fs.readFile(path.join(results, "builds.json")))
					.digest("hex")
			: "heap-diagnostic"
		await fs.access(path.join(results, "builds", testInfo.project.name, "src/package.json"))
		const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-heap-"))
		const workspace = path.join(temporaryRoot, "workspace")
		const userData = path.join(temporaryRoot, "user-data")
		const extensions = path.join(temporaryRoot, "extensions")
		await Promise.all([workspace, userData, extensions].map((directory) => fs.mkdir(directory)))
		const mock = new LLMock({ port: 0 })
		if (performanceMode) {
			mock.addFixture({
				match: { systemMessage: /analyze the conversation/ },
				response: {
					content:
						"The user supplied a fixed dataset. The task is complete. Preserve the dataset boundaries.",
				},
			})
			mock.addFixture({
				match: { userMessage: "PERFORMANCE_STREAM" },
				streamingProfile: { ttft: 10, tps: 10000, jitter: 0 },
				response: {
					toolCalls: [
						{
							name: "attempt_completion",
							arguments: JSON.stringify({
								result: "PERF_STREAM_COMPLETED\n" + "A bounded streaming response.\n".repeat(100),
							}),
							id: "call_performance_stream",
						},
					],
				},
			})
		}
		for (const marker of [SMALL_TASK_MARKER, "HEAP_TRANSCRIPT_SEED"]) {
			mock.addFixture({
				match: { userMessage: marker },
				response: {
					toolCalls: [
						{
							name: "attempt_completion",
							arguments: JSON.stringify({ result: `${marker}_COMPLETED` }),
							id: `call_${marker}`,
						},
					],
				},
			})
		}
		let app: ElectronApplication | undefined
		let client: CDPSession | undefined
		let heapSampler: ReturnType<typeof sampleHeap> | undefined
		try {
			await mock.start()
			const executablePath =
				process.env.HEAP_VSCODE_EXECUTABLE ??
				(await downloadAndUnzipVSCode({ version: packageJson.devDependencies["@types/vscode"] }))
			const launch = (phase: "seed" | "measure") =>
				_electron.launch({
					executablePath,
					args: [
						workspace,
						`--extensionDevelopmentPath=${path.join(results, "builds", testInfo.project.name, "src")}`,
						`--extensionTestsPath=${path.join(packageRoot, "out/heap/sceneController")}`,
						`--user-data-dir=${userData}`,
						`--extensions-dir=${extensions}`,
						"--disable-workspace-trust",
						"--skip-welcome",
						"--skip-release-notes",
						"--disable-updates",
						"--disable-gpu",
						"--force-device-scale-factor=1",
					],
					env: {
						...replayEnvironment(process.env, path.join(temporaryRoot, "home")),
						AIMOCK_URL: mock.url,
						HEAP_RUN_DIR: temporaryRoot,
						HEAP_WORKLOAD: workload,
						HEAP_PHASE: phase,
						ZOO_PERFORMANCE_REPLAY: performanceMode ? "1" : "0",
						ZOO_PERFORMANCE_SAMPLING: samplingEnabled ? "1" : "0",
						HTTP_PROXY: "http://127.0.0.1:9",
						HTTPS_PROXY: "http://127.0.0.1:9",
						ALL_PROXY: "http://127.0.0.1:9",
						NO_PROXY: "127.0.0.1,localhost",
					},
					locale: "en-US",
					timezoneId: "UTC",
					timeout: 60_000,
				})

			app = await launch("seed")
			const seedRuntime = await app.evaluate(({ app }) =>
				JSON.stringify({ vscode: app.getVersion(), ...process.versions }),
			)
			await waitForFile(path.join(temporaryRoot, "seed.ready"))
			await fs.writeFile(path.join(temporaryRoot, "seed.close"), "close")
			await app.close()
			app = undefined
			// No extension host is alive while replacing the persisted transcript.
			const seed = JSON.parse(await fs.readFile(path.join(temporaryRoot, "seed.ready"), "utf8")) as {
				largeTaskId: string
			}
			await safeWriteJson(
				path.join(temporaryRoot, "storage/tasks", seed.largeTaskId, "ui_messages.json"),
				createTranscript(workload),
			)
			if (performanceMode)
				await safeWriteJson(
					path.join(temporaryRoot, "storage/tasks", seed.largeTaskId, "api_conversation_history.json"),
					[
						{
							role: "user",
							content: [
								{
									type: "text",
									text:
										"A fixed context-pressure dataset.\n" +
										"row: preserve the bounded dataset and its acceptance conditions.\n".repeat(
											1000,
										),
								},
							],
							ts: 1,
						},
						{
							role: "assistant",
							content: [
								{
									type: "text",
									text: "The fixed dataset has been read. No code changes are required.",
								},
							],
							ts: 2,
						},
					],
				)
			app = await launch("measure")
			const measuredRuntime = await app.evaluate(({ app }) =>
				JSON.stringify({ vscode: app.getVersion(), ...process.versions }),
			)
			if (performanceMode) assertReplayRuntimeIdentity(seedRuntime, measuredRuntime)
			const page = await app.firstWindow()
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1200, height: 800 }),
			)
			if (!performanceMode) await waitForFile(path.join(temporaryRoot, "empty.ready"))
			let content: Frame | undefined
			await expect
				.poll(() => {
					const parent = page
						.frames()
						.find((frame) => frame.url().includes("extensionId=ZooCodeOrganization.zoo-code"))
					content = parent?.childFrames().find((frame) => frame.url().includes("/fake.html"))
					return Boolean(content)
				})
				.toBe(true)
			if (!content) throw new Error("Zoo Code webview content frame not found")
			// The content iframe may share its CDP target with the outer webview.
			let targetFrame: Frame | null = content
			while (targetFrame) {
				try {
					client = await app.context().newCDPSession(targetFrame)
					break
				} catch (error) {
					if (!(error instanceof Error) || !error.message.includes("does not have a separate CDP session"))
						throw error
					targetFrame = targetFrame.parentFrame()
				}
			}
			if (!client) throw new Error("No CDP target found for the webview")
			if (!performanceMode) await client.send("HeapProfiler.enable")
			if (performanceMode) await client.send("Performance.enable")
			const target = await client.send("Target.getTargetInfo")
			expect(target.targetInfo.url).toContain("vscode-webview")
			const stages: Record<string, unknown> = {}
			for (const stage of performanceMode
				? ["empty", "loaded", "condensed", "switched", "streamed"]
				: ["empty", "loaded", "switched"]) {
				if (performanceMode && samplingEnabled)
					heapSampler = sampleHeap(async () => {
						if (!client) throw new Error("Renderer session missing")
						return (await client.send("Runtime.getHeapUsage")).usedSize
					})
				const before = performanceMode ? await client.send("Performance.getMetrics") : undefined
				const reactBefore = performanceMode
					? await content.evaluate(
							() =>
								(window as Window & { __zooEvaluationRender?: { commits: number; durationMs: number } })
									.__zooEvaluationRender ?? null,
						)
					: null
				const start = performance.now()
				if (performanceMode) await fs.writeFile(path.join(temporaryRoot, `${stage}.start`), "start")
				if (stage === "condensed") {
					await waitForFile(path.join(temporaryRoot, "condense.armed"))
					await content.getByRole("button", { name: "Intelligently condense context", exact: true }).click()
				}
				await waitForFile(path.join(temporaryRoot, `${stage}.ready`))
				if (stage !== "empty") {
					await expect(
						content
							.getByText(
								stage === "loaded"
									? LARGE_TASK_MARKER
									: stage === "streamed"
										? "PERF_STREAM_COMPLETED"
										: stage === "condensed"
											? "Context Condensed"
											: `${SMALL_TASK_MARKER}_COMPLETED`,
								{
									exact: false,
								},
							)
							.first(),
					).toBeVisible()
				}
				await content.evaluate(async () => {
					await document.fonts.ready
					await new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
					)
				})
				if (performanceMode) {
					const end = performance.now()
					const after = await client.send("Performance.getMetrics")
					const heap = await client.send("Runtime.getHeapUsage")
					const metrics = (values: { metrics: { name: string; value: number }[] } | undefined) =>
						Object.fromEntries((values?.metrics ?? []).map((metric) => [metric.name, metric.value]))
					const a = metrics(before),
						b = metrics(after)
					const reactAfter = await content.evaluate(
						() =>
							(window as Window & { __zooEvaluationRender?: { commits: number; durationMs: number } })
								.__zooEvaluationRender ?? null,
					)
					stages[stage] = {
						updateLatencyMs: end - start,
						heapUsedBytes: heap.usedSize,
						rendererPeakHeap: (await heapSampler?.stop()) ?? {
							peakBytes: null,
							samples: 0,
							intervalMs: 50,
						},
						layoutMs: 1000 * ((b.LayoutDuration ?? NaN) - (a.LayoutDuration ?? NaN)),
						styleMs: 1000 * ((b.RecalcStyleDuration ?? NaN) - (a.RecalcStyleDuration ?? NaN)),
						scriptMs: 1000 * ((b.ScriptDuration ?? NaN) - (a.ScriptDuration ?? NaN)),
						react: reactAfter
							? {
									commits: reactAfter.commits - (reactBefore?.commits ?? 0),
									durationMs: reactAfter.durationMs - (reactBefore?.durationMs ?? 0),
								}
							: null,
					}
				} else stages[stage] = await capture(client, testInfo.outputPath(`${stage}.heapsnapshot`))
				await fs.writeFile(path.join(temporaryRoot, `${stage}.continue`), "continue")
				if (performanceMode) {
					await waitForFile(path.join(temporaryRoot, `${stage}.host.json`))
					stages[`${stage}Host`] = JSON.parse(
						await fs.readFile(path.join(temporaryRoot, `${stage}.host.json`), "utf8"),
					) as unknown
				}
			}
			await waitForFile(path.join(temporaryRoot, "done"))
			const measurement = {
				variant: testInfo.project.name,
				workload,
				repeat: testInfo.repeatEachIndex + Number(process.env.HEAP_REPEAT_OFFSET ?? 0),
				generation: process.env.HEAP_PERFORMANCE_GENERATION ?? "manual",
				buildIdentity,
				samplingEnabled,
				vscode: measuredRuntime,
				target,
				stages,
			}
			await safeWriteJson(testInfo.outputPath("measurement.json"), {
				...measurement,
				mode: performanceMode ? "performance-replay-v1" : "heap-diagnostic",
				hardware: {
					cpus: os.cpus()[0]?.model,
					cores: os.cpus().length,
					memoryBytes: os.totalmem(),
					platform: os.platform(),
					arch: os.arch(),
				},
			})
			await testInfo.attach("measurement", { body: JSON.stringify(measurement), contentType: "application/json" })
		} catch (error) {
			if (app)
				await (
					await app.firstWindow()
				)
					.screenshot({ path: testInfo.outputPath("failure.png") })
					.catch(() => undefined)
			await fs
				.cp(path.join(userData, "logs"), testInfo.outputPath("logs"), { recursive: true })
				.catch(() => undefined)
			throw error
		} finally {
			await fs.writeFile(path.join(temporaryRoot, "close"), "close").catch(() => undefined)
			await heapSampler?.stop()
			await client?.detach().catch(() => undefined)
			await app?.close().catch(() => undefined)
			await mock.stop().catch(() => undefined)
			await fs.rm(temporaryRoot, { recursive: true, force: true })
		}
	})
}
