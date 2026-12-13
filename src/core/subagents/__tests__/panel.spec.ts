import { makeExtensionContext } from "../../../test-utils/vscode"
import { subagents } from "../manager"
import { showSubagents } from "../panel"

const surface = vi.hoisted(() => ({
	receive: vi.fn<(message: unknown) => void>(),
	close: vi.fn<() => void>(),
	post: vi.fn(),
	reveal: vi.fn(),
	dispose: vi.fn(),
}))

vi.mock("vscode", () => ({
	env: { language: "ko" },
	ViewColumn: { Beside: 2 },
	Uri: { joinPath: () => "/assets" },
	window: {
		createWebviewPanel: () => ({
			reveal: surface.reveal,
			onDidDispose: (listener: () => void) => surface.close.mockImplementation(listener),
			webview: {
				asWebviewUri: (path: string) => path,
				postMessage: surface.post,
				onDidReceiveMessage: (listener: (message: unknown) => void) => {
					surface.receive.mockImplementation(listener)
					return { dispose: surface.dispose }
				},
			},
		}),
	},
}))

it("restores the panel without interrupting workers and stops only a visible run", async () => {
	const owner = { taskId: "parent" }
	const context = makeExtensionContext()
	subagents.configure(true, 2)
	try {
		const worker = (signal: AbortSignal) =>
			new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("late")))
		const first = subagents.spawn(owner, "a", "first", worker)
		const second = subagents.spawn(owner, "b", "second", worker)
		const queued = subagents.spawn(owner, "c", "third", async () => "answer")
		showSubagents(context, () => owner)
		showSubagents(context, () => owner)
		expect(surface.reveal).toHaveBeenCalledOnce()
		surface.receive({ type: "stopSubagent", text: first })
		expect(subagents.status(owner, [first])[0].state).toBe("running")
		surface.receive({ type: "subagentMonitorReady" })
		surface.close()
		expect(surface.dispose).toHaveBeenCalledOnce()
		showSubagents(context, () => owner)
		surface.receive({ type: "subagentMonitorReady" })
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents: subagents.snapshots() })
		const waiting = subagents.wait(owner, [first, queued], "all", 1000)
		surface.receive({ type: "stopSubagent", text: first })
		expect((await waiting).agents.map((agent) => agent.state)).toEqual(["cancelled", "succeeded"])
		expect(subagents.status(owner, [second])[0].state).toBe("running")
	} finally {
		surface.close()
		subagents.release(owner)
	}
})

it("updates Finished when an open monitor switches to a restored chat", async () => {
	vi.useFakeTimers()
	const context = makeExtensionContext()
	const owner = { taskId: "parent" }
	let current: typeof owner | undefined
	const message = { type: "ask" as const, ask: "tool" as const, ts: 1 }
	try {
		subagents.configure(true, 1)
		const id = subagents.spawn(owner, "a", "Review", async () => "answer", message)
		const { agents } = await subagents.wait(owner, [id], "all", 1000)
		subagents.release(owner)
		showSubagents(context, () => current)
		surface.receive({ type: "subagentMonitorReady" })
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents: [] })

		current = { ...owner }
		subagents.restore(current, [structuredClone(message)], [])
		await vi.advanceTimersByTimeAsync(100)
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents })
		surface.receive({ type: "stopSubagent", text: id })
		expect(subagents.snapshots(current)).toEqual(agents)

		showSubagents(context, () => ({ taskId: "another" }))
		expect(surface.post).toHaveBeenLastCalledWith({ type: "subagentSnapshot", agents: [] })
	} finally {
		surface.close()
		subagents.release(owner)
		vi.useRealTimers()
	}
})
