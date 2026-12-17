import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { after, describe, it } from "node:test"
import { RooCodeEventName, TaskCommandName, type TaskCommand, type TaskEvent } from "@roo-code/types"
import { runCodingFixtureOnce, stopOnFinalCompletionMessage, withWorkspaceCapture } from "./coding-run.ts"
import { createLocalSubprocessGradingRuntime } from "./coding-grader.ts"
import type { AgentClient, AgentHost, AgentRuntime, FinalWorkspaceSnapshot } from "./runner.ts"
import type { AgentFixtureWorkspaceFile } from "./contract.ts"
import type { AgentTrace } from "./trace.ts"
import { codingBundle } from "./coding-suite.ts"

// Deterministic clock: each pause advances time by 100 ms so the substrate's
// bounded windows expire without real waiting.
interface SyntheticOptions {
	finalFiles: AgentFixtureWorkspaceFile[]
	complete: boolean
	// Emits the model's final non-partial completion_result message instead
	// of the accepted TaskCompleted event.
	completeByMessageOnly?: boolean
	// Emits only a partial completion_result message. The headless stop
	// policy must never treat it as final.
	completeByPartialMessageOnly?: boolean
	// Rejects the final-workspace read, as a broken capture does.
	failWorkspaceRead?: boolean
	// Reports the final-workspace capture as truncated, as a bounded walker
	// over an oversized tree does.
	truncateWorkspaceRead?: boolean
}

const syntheticRuntime = (options: SyntheticOptions): { runtime: AgentRuntime; traces: AgentTrace[] } => {
	const traces: AgentTrace[] = []
	let listener: ((event: unknown) => void) | undefined
	let fakeNow = 0
	const host: AgentHost = {
		get exited() {
			return true
		},
		onExit: () => {},
		signal: () => {},
	}
	const client: AgentClient = {
		isReady: true,
		onTaskEvent: (l) => {
			listener = l
		},
		onDisconnect: () => {},
		sendCommand: (command: TaskCommand) => {
			if (command.commandName !== TaskCommandName.StartNewTask) return
			const requestId = (command.data as { requestId: string }).requestId
			const emit = (event: TaskEvent): void => listener?.(event)
			emit({
				eventName: RooCodeEventName.TaskStartResponse,
				payload: [{ requestId, success: true, taskId: "task-1" }],
			})
			if (options.completeByMessageOnly || options.completeByPartialMessageOnly) {
				// The model reports completion, but the accepted TaskCompleted
				// event never fires. This is the headless completion path. The
				// partial variant streams the message with partial: true, which
				// the stop policy must reject. The synthetic message satisfies
				// the Message payload shape; the cast names the variant the
				// schema accepts.
				emit({
					eventName: RooCodeEventName.Message,
					payload: [
						{
							taskId: "task-1",
							action: "created",
							message: {
								type: "say",
								say: "completion_result",
								ts: 1,
								text: "Task finished.",
								...(options.completeByPartialMessageOnly ? { partial: true } : {}),
							},
						},
					],
				} as unknown as TaskEvent)
				return
			}
			if (options.complete)
				emit({
					eventName: RooCodeEventName.TaskCompleted,
					payload: [
						"task-1",
						{ totalTokensIn: 1_000, totalTokensOut: 200, totalCost: 0.01, contextTokens: 5_000 },
						{ apply_diff: { attempts: 1, failures: 0 } },
						{ isSubtask: false },
					],
				})
		},
		disconnect: () => {},
	}
	const runtime: AgentRuntime = {
		launch: async () => host,
		connect: () => client,
		cleanup: async () => {},
		writeArtifact: async (fileName, value) => {
			if (fileName === "trace.json") traces.push(value as AgentTrace)
		},
		onInterrupt: () => () => {},
		now: () => fakeNow,
		pause: async () => {
			fakeNow += 100
		},
		readFinalWorkspace: async (): Promise<FinalWorkspaceSnapshot> => {
			if (options.failWorkspaceRead) throw new Error("unreadable workspace")
			return { files: options.finalFiles, truncated: options.truncateWorkspaceRead === true }
		},
	}
	return { runtime, traces }
}

const finalFilesWith = (solution: AgentFixtureWorkspaceFile): AgentFixtureWorkspaceFile[] => {
	const bundle = codingBundle("clamp-range")
	return bundle.fixture.workspace.files.map((file) => (file.path === solution.path ? { ...solution } : { ...file }))
}

describe("coding run orchestration", () => {
	// Every scratch directory is removed in the after hook, which completes
	// before the test process exits. No async work rides on an exit handler.
	const scratchDirs: string[] = []
	after(async () => {
		for (const dir of scratchDirs) await fs.rm(dir, { recursive: true, force: true })
	})
	const scratch = async (): Promise<string> => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "coding-run-test-"))
		scratchDirs.push(dir)
		return dir
	}

	it("prepares host telemetry through the capture wrapper before task dispatch", async () => {
		const { runtime } = syntheticRuntime({ finalFiles: [], complete: false })
		const order: string[] = []
		let release!: () => void
		let entered!: () => void
		const preparing = new Promise<void>((resolve) => {
			entered = resolve
		})
		const pending = new Promise<void>((resolve) => {
			release = resolve
		})
		runtime.prepareHostPerformance = async function () {
			assert.equal(this, runtime)
			order.push("prepare")
			entered()
			await pending
		}
		const connect = runtime.connect.bind(runtime)
		runtime.connect = () => {
			const client = connect()
			return {
				...client,
				sendCommand(command) {
					if (command.commandName === TaskCommandName.StartNewTask) order.push("dispatch")
					client.sendCommand(command)
				},
			}
		}
		const running = runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 0,
			credential: "mock",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		await preparing
		try {
			await new Promise((resolve) => setImmediate(resolve))
			assert.deepEqual(order, ["prepare"])
		} finally {
			release()
		}
		await running
		assert.deepEqual(order, ["prepare", "dispatch"])
	})

	it("grades a completed correct run as correct", async () => {
		const bundle = codingBundle("clamp-range")
		const { runtime, traces } = syntheticRuntime({
			finalFiles: finalFilesWith(bundle.grading.correctSolution[0]!),
			complete: true,
		})
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 0,
			credential: "sk-test",
			runtime,
			gradingRuntime: {
				...createLocalSubprocessGradingRuntime(),
				imageDigest: async () => ({ available: true, value: "sha256:run-image" }),
			},
			scratchDir: await scratch(),
		})
		assert.equal(record.outcome.outcome, "correct")
		assert.equal(record.executionCode, "COMPLETED")
		assert.equal(record.metrics.performance?.phases.gradingMs.available, true)
		assert.equal(record.grading?.kind, "passed")
		assert.equal(record.graderImageDigest, "sha256:run-image")
		assert.equal(record.metrics.outcome.outcome, "correct")
		// Usage lacks cache counts, so cost accounting stays incomplete.
		assert.equal(record.metrics.cost.accountingComplete, false)
		assert.equal(traces.length, 1)
	})

	it("grades a completed but wrong workspace as incorrect", async () => {
		const bundle = codingBundle("clamp-range")
		const incorrect = bundle.grading.incorrectSolution[0]!
		const { runtime } = syntheticRuntime({ finalFiles: finalFilesWith(incorrect), complete: true })
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 1,
			credential: "sk-test",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		// The agent completed; the hidden tests still fail.
		assert.equal(record.outcome.outcome, "incorrect")
		assert.equal(record.grading?.kind, "failed")
		assert.ok((record.grading?.failedCount ?? 0) > 0)
	})

	it("reports a run-window expiry as timed out without grading", async () => {
		const { runtime } = syntheticRuntime({ finalFiles: [], complete: false })
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 2,
			credential: "sk-test",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		assert.equal(record.outcome.outcome, "timed-out")
		assert.equal(record.grading, undefined)
		assert.equal(record.metrics.performance?.phases.gradingMs.available, false)
		assert.equal(record.executionCode, "TASK_RUN_TIMEOUT")
	})

	it("captures the workspace only through cleanup and never leaks scratch paths", async () => {
		const bundle = codingBundle("clamp-range")
		const inner = syntheticRuntime({
			finalFiles: finalFilesWith(bundle.grading.correctSolution[0]!),
			complete: false,
		})
		const captured = withWorkspaceCapture(inner.runtime)
		assert.equal(captured.getSnapshot(), undefined)
		await captured.runtime.cleanup()
		const snapshot = captured.getSnapshot()
		assert.ok(snapshot)
		assert.equal(snapshot.truncated, false)
		assert.ok(snapshot.files.length > 0)
	})

	it("stops on the final completion message without an accepted TaskCompleted and grades independently", async () => {
		const bundle = codingBundle("clamp-range")
		const { runtime } = syntheticRuntime({
			finalFiles: finalFilesWith(bundle.grading.correctSolution[0]!),
			complete: false,
			completeByMessageOnly: true,
		})
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 3,
			credential: "sk-test",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		// The run stopped on the headless policy instead of waiting for the
		// task-run window, never claimed an accepted completion, and the
		// hidden tests still decide the outcome.
		assert.equal(record.executionCode, "STOPPED")
		assert.equal(record.outcome.outcome, "correct")
		assert.equal(record.grading?.kind, "passed")
		assert.equal(record.trace?.execution.stopReason, "adapterStopAfterCompletionMessage")
		assert.equal(record.trace?.execution.completionMessageSeen, true)
	})

	it("reports a rejected final-workspace read as finalWorkspaceUnavailable without grading", async () => {
		const { runtime } = syntheticRuntime({ finalFiles: [], complete: true, failWorkspaceRead: true })
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 4,
			credential: "sk-test",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		// An infrastructure fault must never become an incorrect verdict from
		// an empty workspace.
		assert.equal(record.outcome.outcome, "infrastructure-failure")
		assert.equal(record.outcome.reason, "finalWorkspaceUnavailable")
		assert.equal(record.grading, undefined)
		assert.equal(record.metrics.performance?.phases.gradingMs.available, false)
	})

	it("never rereads the workspace once a snapshot is captured", async () => {
		const bundle = codingBundle("clamp-range")
		const inner = syntheticRuntime({
			finalFiles: finalFilesWith(bundle.grading.correctSolution[0]!),
			complete: false,
		})
		let reads = 0
		const original = inner.runtime.readFinalWorkspace!.bind(inner.runtime)
		inner.runtime.readFinalWorkspace = async () => {
			reads++
			// A second cleanup finds the directory already removed.
			return reads === 1 ? await original() : Promise.reject(new Error("removed"))
		}
		const captured = withWorkspaceCapture(inner.runtime)
		await captured.runtime.cleanup()
		const first = captured.getSnapshot()
		assert.ok(first && first.files.length > 0)
		// Repeated cleanup must not overwrite the captured snapshot.
		await captured.runtime.cleanup()
		assert.equal(captured.getSnapshot(), first)
	})

	const completionSayEvent = (message: Record<string, unknown>): TaskEvent =>
		({
			eventName: RooCodeEventName.Message,
			payload: [{ taskId: "task-1", action: "created", message: { ts: 1, ...message } }],
		}) as unknown as TaskEvent

	it("stops on the final non-partial completion_result say message", () => {
		const observer = stopOnFinalCompletionMessage()
		observer.onAcceptedEvent!(completionSayEvent({ type: "say", say: "completion_result", text: "done" }), "task-1")
		assert.equal(observer.shouldStop!(), true)
	})

	it("never stops on partial, blank, or wrong-say completion messages", () => {
		const rejected = [
			{ name: "partial", message: { type: "say", say: "completion_result", text: "working", partial: true } },
			{ name: "blank", message: { type: "say", say: "completion_result", text: "  \n\t " } },
			{ name: "wrongSay", message: { type: "say", say: "text", text: "progress note" } },
		]
		for (const { name, message } of rejected) {
			const observer = stopOnFinalCompletionMessage()
			observer.onAcceptedEvent!(completionSayEvent(message), "task-1")
			assert.equal(observer.shouldStop!(), false, `observer must not stop on a ${name} completion message`)
		}
	})

	it(
		"skips grading and reports infrastructure failure when the snapshot is truncated",
		{ timeout: 30_000 },
		async () => {
			const bundle = codingBundle("clamp-range")
			const { runtime } = syntheticRuntime({
				finalFiles: finalFilesWith(bundle.grading.correctSolution[0]!),
				complete: true,
				truncateWorkspaceRead: true,
			})
			const record = await runCodingFixtureOnce({
				fixtureName: "clamp-range",
				repIndex: 5,
				credential: "sk-test",
				runtime,
				gradingRuntime: createLocalSubprocessGradingRuntime(),
				scratchDir: await scratch(),
			})
			// A truncated capture is incomplete harness data. Grading it could
			// score missing files as a wrong answer, so it never grades.
			assert.equal(record.outcome.outcome, "infrastructure-failure")
			assert.equal(record.outcome.reason, "finalWorkspaceTruncated")
			assert.equal(record.grading, undefined)
			assert.equal(record.metrics.performance?.phases.gradingMs.available, false)
			assert.equal(record.finalWorkspaceTruncated, true)
		},
	)

	it("keeps grading a complete snapshot", { timeout: 30_000 }, async () => {
		const bundle = codingBundle("clamp-range")
		const { runtime } = syntheticRuntime({
			finalFiles: finalFilesWith(bundle.grading.correctSolution[0]!),
			complete: true,
			truncateWorkspaceRead: false,
		})
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 6,
			credential: "sk-test",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		assert.equal(record.outcome.outcome, "correct")
		assert.equal(record.grading?.kind, "passed")
		assert.equal(record.finalWorkspaceTruncated, false)
	})

	it("times out a run that only ever streams a partial completion message", { timeout: 30_000 }, async () => {
		const { runtime } = syntheticRuntime({
			finalFiles: [],
			complete: false,
			completeByPartialMessageOnly: true,
		})
		const record = await runCodingFixtureOnce({
			fixtureName: "clamp-range",
			repIndex: 7,
			credential: "sk-test",
			runtime,
			gradingRuntime: createLocalSubprocessGradingRuntime(),
			scratchDir: await scratch(),
		})
		// The partial message never satisfies the stop policy, so the run
		// window expires instead of stopping early. A timeout is never graded.
		assert.equal(record.executionCode, "TASK_RUN_TIMEOUT")
		assert.equal(record.outcome.outcome, "timed-out")
		assert.equal(record.grading, undefined)
		assert.equal(record.metrics.performance?.phases.gradingMs.available, false)
		assert.equal(record.trace?.execution.stopReason, "runTimeout")
		assert.equal(record.trace?.execution.completionMessageSeen, false)
	})
})

it("passes frozen fixture tests to the grading runtime after deletion", async () => {
	const bundle = codingBundle("clamp-range")
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "frozen-run-"))
	let graded = false
	try {
		const record = await runCodingFixtureOnce({
			fixtureName: bundle.fixture.identity.name,
			repIndex: 0,
			credential: "test-only",
			runtime: syntheticRuntime({ finalFiles: [...bundle.grading.correctSolution], complete: true }).runtime,
			gradingRuntime: {
				isolation: "local-subprocess",
				run: async (job) => {
					graded = true
					for (const file of bundle.fixture.workspace.files.filter((file) => file.path.startsWith("test/"))) {
						assert.equal(await fs.readFile(path.join(job.gradingDir, file.path), "utf8"), file.content)
					}
					return { kind: "grading-failure", isolation: "local-subprocess", reason: "test-runtime" }
				},
			},
			scratchDir: scratch,
		})
		assert.equal(graded, true)
		// runGrader catches callback assertions and reports graderRuntimeFailed.
		assert.deepEqual(record.grading, {
			kind: "grading-failure",
			isolation: "local-subprocess",
			reason: "test-runtime",
		})
	} finally {
		await fs.rm(scratch, { recursive: true, force: true })
	}
})

it("keeps every launcher capability available through the capture adapter", async () => {
	const { createHostRuntime } = await import("./launcher.ts")
	const inner = createHostRuntime({ root: path.resolve("."), artifactsDir: os.tmpdir() })
	const outer = withWorkspaceCapture(inner).runtime
	for (const key of Object.keys(inner) as (keyof AgentRuntime)[])
		if (typeof inner[key] === "function")
			assert.equal(typeof outer[key], "function", `lost runtime capability: ${key}`)
})
