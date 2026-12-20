import type { ClineMessage } from "@roo-code/types"

export interface StepStat {
	category: "read" | "edit" | "command" | "search" | "browser" | "other"
	count: number
	active: boolean
}

export type SubagentStatus = "running" | "queued" | "completed" | "failed" | "cancelled"

export interface SubagentStat {
	role: string
	status: SubagentStatus
}

export interface CheckStat {
	command: string
	status: "running" | "passed" | "failed"
}

export interface RunSummaryData {
	steps: StepStat[]
	subagents: SubagentStat[]
	checks: CheckStat[]
}

const READ_TOOLS = new Set(["readFile", "readCommandOutput", "listFilesTopLevel", "listFilesRecursive"])
const EDIT_TOOLS = new Set([
	"editedExistingFile",
	"appliedDiff",
	"newFileCreated",
	"updatedTodoList",
	"apply_patch",
	"edit_file",
	"write_to_file",
	"insert_content",
	"search_and_replace",
	"generate_image",
])
const COMMAND_TOOLS = new Set(["executeCommand", "startBackgroundCommand", "stopBackgroundCommand", "runSubagents", "run_subagents"])
const SEARCH_TOOLS = new Set(["searchFiles", "codebaseSearch", "code_navigation", "web_search", "fetch_url"])

export function classifyTool(tool: string | undefined): StepStat["category"] | null {
	if (!tool) {
		return null
	}
	if (READ_TOOLS.has(tool)) {
		return "read"
	}
	if (EDIT_TOOLS.has(tool)) {
		return "edit"
	}
	if (COMMAND_TOOLS.has(tool)) {
		return "command"
	}
	if (SEARCH_TOOLS.has(tool)) {
		return "search"
	}
	if (tool === "browser_action") {
		return "browser"
	}
	return "other"
}

function safeJson(text: string | undefined): Record<string, unknown> | null {
	if (!text) {
		return null
	}
	try {
		const parsed = JSON.parse(text)
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null
	} catch {
		return null
	}
}

const OUTPUT_MARKER = "Output:"

/** Index right after the last user turn (task or user_feedback) — only that turn is summarised. */
function lastTurnStart(messages: readonly ClineMessage[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]
		if (msg.type === "say" && (msg.say === "user_feedback" || msg.say === "task")) {
			return i + 1
		}
	}
	return 0
}

/** Aggregate the current turn's chat messages into steps, subagents and command checks. */
export function parseRunSummary(allMessages: readonly ClineMessage[]): RunSummaryData {
	const messages = allMessages.slice(lastTurnStart(allMessages))
	const steps = new Map<string, StepStat>()
	const subagents = new Map<string, SubagentStat>()
	const checks = new Map<string, CheckStat>()
	const seenToolTs = new Set<number>()

	const addStep = (category: StepStat["category"], active: boolean) => {
		const existing = steps.get(category)
		if (existing) {
			existing.count += 1
			existing.active = existing.active || active
		} else {
			steps.set(category, { category, count: 1, active })
		}
	}

	for (const msg of messages) {
		const payload = safeJson(msg.text)

		if (msg.type === "ask" && msg.ask === "command") {
			// Command messages carry "<command>\nOutput:\n<output>" and are updated
			// in place, so one ts is one executed command.
			const raw = msg.text ?? ""
			const commandLine = raw.split(OUTPUT_MARKER)[0].trim().split("\n")[0].trim()
			const binary = commandLine.split(/\s+/)[0]
			if (!binary) {
				continue
			}
			if (!seenToolTs.has(msg.ts)) {
				seenToolTs.add(msg.ts)
				addStep("command", msg.partial === true)
			}
			const hasOutput = raw.includes(OUTPUT_MARKER) && (raw.split(OUTPUT_MARKER)[1]?.trim().length ?? 0) > 0
			checks.set(binary, {
				command: binary,
				status: msg.partial === true ? "running" : hasOutput && msg.isAnswered ? "passed" : "failed",
			})
			continue
		}

		if (msg.type === "say" && msg.say === "tool") {
			const tool = payload?.tool as string | undefined
			const category = classifyTool(tool)
			if (category) {
				if (!seenToolTs.has(msg.ts)) {
					seenToolTs.add(msg.ts)
					addStep(category, msg.partial === true)
				} else if (msg.partial !== true) {
					// A finished update clears the "active" flag of that step.
					const step = steps.get(category)
					if (step) {
						step.active = false
					}
				}
			}

			const agents = Array.isArray(payload?.subagents) ? (payload.subagents as Array<Record<string, unknown>>) : null
			if (agents) {
				for (const agent of agents) {
					const id = String(agent.id ?? agent.role ?? "subagent")
					subagents.set(id, {
						role: String(agent.role ?? "subagent"),
						status: String(agent.status ?? "running") as SubagentStatus,
					})
				}
			}
		}
	}

	return {
		steps: [...steps.values()],
		subagents: [...subagents.values()],
		checks: [...checks.values()],
	}
}

export function countRunSummary(data: RunSummaryData, todos?: readonly { completed?: boolean; status?: string }[]) {
	const totalSteps = data.steps.reduce((sum, step) => sum + step.count, 0)
	const runningSubagents = data.subagents.filter((s) => s.status === "running" || s.status === "queued").length
	const passedChecks = data.checks.filter((c) => c.status === "passed").length
	const failedChecks = data.checks.filter((c) => c.status !== "passed").length
	const todosTotal = todos?.length ?? 0
	const todosDone = todos?.filter((todo) => todo.completed === true || todo.status === "completed").length ?? 0
	return {
		totalSteps,
		activeStep: data.steps.find((step) => step.active),
		runningSubagents,
		passedChecks,
		failedChecks,
		todosTotal,
		todosDone,
		hasDetails: data.steps.length > 0 || data.subagents.length > 0 || data.checks.length > 0 || todosTotal > 0,
	}
}
