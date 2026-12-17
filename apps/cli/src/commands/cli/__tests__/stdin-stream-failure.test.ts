import { EventEmitter } from "events"
import { PassThrough } from "stream"
import type { ReadLineOptions } from "readline"
import { AgentLoopState } from "@/agent/agent-state.js"
import { ExtensionClient } from "@/agent/extension-client.js"
import type { ExtensionHost } from "@/agent/extension-host.js"
import type { JsonEventEmitter } from "@/agent/json-event-emitter.js"
import { runStdinStreamMode } from "../stdin-stream.js"

const inputState = vi.hoisted(() => ({ input: undefined as PassThrough | undefined }))
vi.mock("readline", async (importOriginal) => {
	const actual = await importOriginal<typeof import("readline")>()
	return {
		...actual,
		createInterface: (options: ReadLineOptions) => {
			if (!inputState.input) throw new Error("Missing test input")
			return actual.createInterface({ ...options, input: inputState.input })
		},
	}
})

function deferred() {
	let resolve!: () => void
	let reject!: (error: Error) => void
	const promise = new Promise<void>((done, fail) => {
		resolve = done
		reject = fail
	})
	return { promise, resolve, reject }
}

describe("stdin stream task failures", () => {
	afterEach(() => {
		inputState.input?.destroy()
	})

	it.each(["before failure", "after failure", "success"])("settles correctly when stdin closes %s", async (order) => {
		const input = new PassThrough()
		inputState.input = input
		const started = deferred()
		const task = deferred()
		let active = false
		const client = new ExtensionClient({ sendMessage: vi.fn() })
		vi.spyOn(client, "hasActiveTask").mockImplementation(() => active)
		vi.spyOn(client, "getCurrentAsk").mockReturnValue("api_req_failed")
		const runTask = vi.fn(() => {
			active = true
			started.resolve()
			return task.promise
		})
		// This host double provides the client, task promise, event subscription, and idle check used by the start/EOF path.
		const host = Object.assign(new EventEmitter(), {
			client,
			runTask,
			isWaitingForInput: () => true,
		}) as unknown as ExtensionHost
		const emitControl = vi.fn()
		// The start/EOF path uses only these structured output methods.
		const jsonEmitter = { emitControl, emitQueue: vi.fn() } as unknown as JsonEventEmitter
		const failure = new Error("Invalid Requesty base URL setting")
		const run = runStdinStreamMode({ host, jsonEmitter, setStreamRequestId: vi.fn() })
		const settled = order === "success" ? expect(run).resolves.toBeUndefined() : expect(run).rejects.toBe(failure)
		input.write(JSON.stringify({ command: "start", requestId: "request-1", prompt: "test" }) + "\n")
		await started.promise
		if (order === "before failure") {
			input.end()
			await new Promise<void>((resolve) => setImmediate(resolve))
			task.reject(failure)
		} else if (order === "after failure") {
			task.reject(failure)
			await vi.waitFor(() =>
				expect(emitControl).toHaveBeenCalledWith(expect.objectContaining({ code: "task_error" })),
			)
			input.end()
		} else {
			active = false
			client.getEmitter().emit("taskCompleted", {
				success: true,
				stateInfo: {
					state: AgentLoopState.IDLE,
					isWaitingForInput: false,
					isRunning: false,
					isStreaming: false,
					requiredAction: "start_task",
					description: "Task completed",
				},
			})
			task.resolve()
			input.end()
		}
		await settled
		expect(runTask).toHaveBeenCalledTimes(1)
		expect(host.listenerCount("extensionWebviewMessage")).toBe(0)
		expect(client.getEmitter().listenerCount("error")).toBe(0)
		if (order !== "success")
			expect(emitControl).toHaveBeenCalledWith(
				expect.objectContaining({ code: "task_error", content: failure.message, success: false }),
			)
	})
})
