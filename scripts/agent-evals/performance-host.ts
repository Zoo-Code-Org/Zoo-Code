// Loaded only by the evaluation launcher through --extensionTestsPath.
import { createRequire } from "node:module"
import { publishHostPerformance } from "./performance-handoff.ts"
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
	let taskId: string | undefined
	let sampler: ReturnType<typeof createHostSampler> | undefined
	let timer: ReturnType<typeof setInterval> | undefined
	const stop = async (id: string, terminal: HostPerformance["terminal"]) => {
		if (id !== taskId || !sampler) return
		clearInterval(timer)
		const result = sampler.stop(id, terminal, 50)
		sampler = undefined
		await publishHostPerformance(file, result)
	}
	const requestStop = (id: string, terminal: HostPerformance["terminal"]) => {
		void stop(id, terminal).catch(() => console.error("Host performance write failed"))
	}
	api.on(RooCodeEventName.TaskStarted, (id) => {
		if (taskId) return
		taskId = id
		sampler = createHostSampler()
		timer = setInterval(() => sampler?.sample(), 50)
	})
	api.on(RooCodeEventName.Message, (event: { taskId: string; message: ClineMessage }) => {
		const message = event.message
		if (
			message.type === "say" &&
			message.say === "completion_result" &&
			message.partial !== true &&
			message.text?.trim()
		)
			requestStop(event.taskId, "completionMessage")
	})
	api.on(RooCodeEventName.TaskCompleted, (id) => requestStop(id, "taskCompleted"))
	api.on(RooCodeEventName.TaskAborted, (id) => requestStop(id, "aborted"))
	// Tests must remain attached until the controller terminates the host.
	await safeWriteJson(`${file}.ready`, { version: 1 })
	await new Promise<void>(() => {})
}
