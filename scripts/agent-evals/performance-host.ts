// Loaded only by the evaluation launcher through --extensionTestsPath.
import { createRequire } from "node:module"
import { publishHostPerformance } from "./performance-handoff.ts"
import { nextHostCollection, type HostCollectionEvent, type HostCollectionState } from "./performance-host-state.ts"
import { createHostSampler } from "./performance-sampler.ts"
import { RooCodeEventName, type RooCodeAPI, type ClineMessage } from "@roo-code/types"
import { safeWriteJson } from "../../src/utils/safeWriteJson.ts"
import type { HostPerformance } from "./performance.ts"

export async function run(): Promise<void> {
	try {
		await collect()
	} catch {
		console.error("Host performance collector startup failed")
	}
	// A failed optional collector must not terminate the correctness host.
	await new Promise<void>(() => {})
}

async function collect(): Promise<void> {
	const file = process.env.AGENT_EVALS_PERFORMANCE_PATH
	if (!file) throw new Error("Performance path is required")
	// VS Code supplies this module only inside the extension host.
	const vscode = createRequire(__filename)("vscode") as {
		extensions: {
			getExtension(
				id: string,
			): { isActive: boolean; exports: RooCodeAPI; activate(): Promise<RooCodeAPI> } | undefined
		}
	}
	const extension = vscode.extensions.getExtension("ZooCodeOrganization.zoo-code")
	if (!extension) throw new Error("Zoo Code extension not found")
	const api = extension.isActive ? extension.exports : await extension.activate()
	let state: HostCollectionState = { stopped: false }
	let sampler: ReturnType<typeof createHostSampler> | undefined
	let timer: ReturnType<typeof setInterval> | undefined
	const stop = async (id: string, terminal: HostPerformance["terminal"]) => {
		if (id !== state.taskId || !sampler) return
		clearInterval(timer)
		const result = sampler.stop(id, terminal, 50)
		sampler = undefined
		await publishHostPerformance(file, result)
	}

	const observe = (event: HostCollectionEvent) => {
		const next = nextHostCollection(state, event)
		state = next.state
		if (next.action === "start") {
			sampler = createHostSampler()
			timer = setInterval(() => sampler?.sample(), 50)
		} else if (next.action)
			void stop(event.taskId, next.action).catch(() => console.error("Host performance write failed"))
	}
	api.on(RooCodeEventName.TaskStarted, (id) => observe({ kind: "started", taskId: id }))
	api.on(RooCodeEventName.Message, (event: { taskId: string; message: ClineMessage }) =>
		observe({ kind: "message", ...event }),
	)
	api.on(RooCodeEventName.TaskCompleted, (id) => observe({ kind: "completed", taskId: id }))
	api.on(RooCodeEventName.TaskAborted, (id) => observe({ kind: "aborted", taskId: id }))

	// Tests must remain attached until the controller terminates the host.
	await safeWriteJson(`${file}.ready`, { version: 1 })
	await new Promise<void>(() => {})
}
