import type { ClineMessage, TodoItem } from "@roo-code/types"
import { safeJsonParse } from "@roo/core"

export interface StepGroupItem {
	kind: "step_group"
	ts: number
	endTs: number
	type: "say"
	messages: ClineMessage[]
	isActive: boolean
}

export interface TodoChecklistItem {
	kind: "todo_checklist"
	ts: number
	todos: TodoItem[]
	/**
	 * Identity of the checklist's placement in the timeline: the user turn it belongs to.
	 * A turn only ever shows one checklist, so this stays stable while later `updateTodoList`
	 * messages replace the todos in place. Without it the row re-keys on every update.
	 */
	key: string
}

export type ChatDisplayItem = ClineMessage | StepGroupItem | TodoChecklistItem

export function isStepGroupItem(item: ChatDisplayItem): item is StepGroupItem {
	return "kind" in item && item.kind === "step_group"
}

export function isTodoChecklistItem(item: ChatDisplayItem): item is TodoChecklistItem {
	return "kind" in item && item.kind === "todo_checklist"
}

export type StepActionCategory =
	| "readingFiles"
	| "editingFiles"
	| "searchingCode"
	| "runningCommand"
	| "browsing"
	| "mcp"
	| "delegating"
	| "thinking"
	| "updatingPlan"
	| "working"

const READ_TOOLS = new Set([
	"readFile",
	"listFilesTopLevel",
	"listFilesRecursive",
	"codeNavigation",
	"readCommandOutput",
	"readBackgroundOutput",
	"getDiagnostics",
])
const EDIT_TOOLS = new Set([
	"editedExistingFile",
	"appliedDiff",
	"newFileCreated",
	"insertContent",
	"searchAndReplace",
	"search_and_replace",
	"search_replace",
	"edit",
	"edit_file",
	"apply_patch",
	"apply_diff",
	"generateImage",
])
const SEARCH_TOOLS = new Set(["searchFiles", "codebaseSearch", "webSearch", "fetchUrl"])
const COMMAND_TOOLS = new Set([
	"startBackgroundCommand",
	"stopBackgroundCommand",
	"runSlashCommand",
	"schedule",
	"debugSession",
])
const DELEGATION_TOOLS = new Set(["runSubagents", "newTask", "messageSubagent", "manageSubagentWorktree", "finishTask"])
const STANDALONE_TOOLS = new Set(["presentPlan", "renderWidget"])

const BOUNDARY_SAYS = new Set([
	"user_feedback",
	"user_feedback_diff",
	"completion_result",
	"checkpoint_saved",
	"error",
	"diff_error",
	"condense_context",
	"api_req_retry_delayed",
	"api_req_rate_limit_wait",
])

const GROUPABLE_SAYS = new Set([
	"reasoning",
	"api_req_started",
	"command_output",
	"mcp_server_response",
	"codebase_search_result",
	"tool",
])

const NON_GROUPABLE_ASKS = new Set([
	"followup",
	"completion_result",
	"resume_task",
	"resume_completed_task",
	"mistake_limit_reached",
	"payment_required",
	"invalid_model",
	"api_req_failed",
])

export type ToolPayload = { tool?: string; todos?: TodoItem[] }

/**
 * Parsed tool payloads, cached per message object.
 *
 * The message list is updated by replacing the changed object, so a message's text never
 * mutates in place. That makes the object a safe cache key: while the agent streams a turn,
 * every frame reuses the same objects for earlier messages and only the growing tail message
 * misses. Before this cache each tool message was parsed up to three times per frame, once
 * per scan that inspects payloads.
 */
const payloadCache = new WeakMap<ClineMessage, ToolPayload | null>()

function getToolPayload(msg: ClineMessage): ToolPayload | null {
	if (payloadCache.has(msg)) {
		return payloadCache.get(msg) ?? null
	}
	const trimmed = msg.text?.trimStart()
	let payload: ToolPayload | null = null
	if (trimmed && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
		payload = safeJsonParse<ToolPayload>(trimmed) ?? null
	}
	payloadCache.set(msg, payload)
	return payload
}

function isUserTurnStart(msg: ClineMessage): boolean {
	return msg.type === "say" && (msg.say === "task" || msg.say === "user_feedback" || msg.say === "user_feedback_diff")
}

function normalizeForCompletionDedup(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
}

function isDuplicateCompletionText(precedingText: string, completionText: string): boolean {
	const a = normalizeForCompletionDedup(precedingText)
	const b = normalizeForCompletionDedup(completionText)
	if (a.length < 80 || b.length < 80) {
		return false
	}
	if (b.includes(a.slice(0, Math.min(a.length, 160))) || a.includes(b.slice(0, Math.min(b.length, 160)))) {
		return true
	}
	const tokensA = new Set(a.split(" ").filter((t) => t.length >= 2))
	const tokensB = new Set(b.split(" ").filter((t) => t.length >= 2))
	const minSize = Math.min(tokensA.size, tokensB.size)
	if (minSize < 8) {
		return false
	}
	let overlap = 0
	for (const token of tokensA) {
		if (tokensB.has(token)) {
			overlap++
		}
	}
	return overlap / minSize >= 0.55
}

function isCompletionItem(item: ChatDisplayItem): item is ClineMessage {
	if (isStepGroupItem(item) || isTodoChecklistItem(item) || item.partial || !item.text) {
		return false
	}
	return (
		(item.type === "say" && item.say === "completion_result") ||
		(item.type === "ask" && item.ask === "completion_result")
	)
}

function isResolvedTodoUpdate(msg: ClineMessage, options: { isTail: boolean; hasPendingApproval: boolean }): boolean {
	const payload = getToolPayload(msg)
	if (payload?.tool !== "updateTodoList") {
		return false
	}
	// Pending approval asks stay as editable standalone ChatRow cards until answered.
	if (options.isTail && options.hasPendingApproval && msg.type === "ask" && !msg.isAnswered) {
		return false
	}
	return true
}

/**
 * Determine whether a message belongs inside a collapsible step group.
 * Text responses, user messages, standalone rich cards, and active approval prompts
 * remain standalone rows in the timeline.
 */
export function isGroupableStepMessage(
	msg: ClineMessage,
	options: { isTail: boolean; hasPendingApproval: boolean },
): boolean {
	if (msg.type === "say") {
		if (msg.say && BOUNDARY_SAYS.has(msg.say)) {
			return false
		}
		if (msg.say === "text") {
			return !msg.text?.trim()
		}
		return Boolean(msg.say && GROUPABLE_SAYS.has(msg.say))
	}

	if (msg.type === "ask") {
		if (!msg.ask || NON_GROUPABLE_ASKS.has(msg.ask)) {
			return false
		}
		const payload = getToolPayload(msg)
		if (payload?.tool && STANDALONE_TOOLS.has(payload.tool)) {
			return false
		}
		// Never hide an un-answered approval prompt that is waiting at the tail of the chat.
		if (options.isTail && options.hasPendingApproval && !msg.isAnswered) {
			return false
		}
		return msg.ask === "tool" || msg.ask === "command" || msg.ask === "use_mcp_server"
	}

	return false
}

/**
 * Count how many meaningful agent actions exist in a step sequence
 * (excluding internal `api_req_started` bookkeeping and empty text placeholders).
 */
export function countMeaningfulSteps(messages: ClineMessage[]): number {
	let count = 0
	for (const msg of messages) {
		if (
			msg.type === "say" &&
			(msg.say === "api_req_started" || msg.say === "text" || msg.say === "command_output")
		) {
			continue
		}
		count++
	}
	return count > 0 ? count : messages.length
}

/**
 * Check if a message is silent `api_req_started` bookkeeping (no error info to surface).
 * Step groups hide these rows from the expanded timeline to avoid noisy "$0.00xx" spam.
 */
export function isSilentApiReqBookkeeping(msg: ClineMessage): boolean {
	if (msg.type !== "say" || msg.say !== "api_req_started") {
		return false
	}
	const info = getToolPayload(msg) as { streamingFailedMessage?: string; cancelReason?: string } | null
	return !info?.streamingFailedMessage && !info?.cancelReason
}

/**
 * Infer a category label for a single step message.
 */
export function inferStepCategory(msg: ClineMessage): StepActionCategory {
	if (msg.say === "command_output" || msg.ask === "command") {
		return "runningCommand"
	}
	if (msg.say === "mcp_server_response" || msg.ask === "use_mcp_server") {
		return "mcp"
	}
	if (msg.say === "codebase_search_result") {
		return "searchingCode"
	}
	const payload = getToolPayload(msg)
	if (payload?.tool) {
		if (READ_TOOLS.has(payload.tool)) return "readingFiles"
		if (EDIT_TOOLS.has(payload.tool)) return "editingFiles"
		if (SEARCH_TOOLS.has(payload.tool)) return "searchingCode"
		if (COMMAND_TOOLS.has(payload.tool)) return "runningCommand"
		if (DELEGATION_TOOLS.has(payload.tool)) return "delegating"
		if (payload.tool === "updateTodoList") return "updatingPlan"
		if (payload.tool === "browserAction") return "browsing"
	}
	if (msg.say === "reasoning") {
		return "thinking"
	}
	return "working"
}

/**
 * Infer a short category label for the currently running or latest step in a group.
 */
export function inferLatestStepCategory(messages: ClineMessage[]): StepActionCategory {
	for (let i = messages.length - 1; i >= 0; i--) {
		const category = inferStepCategory(messages[i])
		if (category !== "working") {
			return category
		}
	}
	return "working"
}

/**
 * Group consecutive non-boundary agent steps (>= 2 messages with at least one meaningful step)
 * into compact collapsible `StepGroupItem` rows, rendering the latest resolved `updateTodoList`
 * per user turn inline as a `TodoChecklistItem` inside the stream.
 */
export function groupChatSteps(
	messages: ClineMessage[],
	options: { isStreaming: boolean; hasPendingApproval: boolean; latestTodos?: TodoItem[] },
): ChatDisplayItem[] {
	const result: ChatDisplayItem[] = []
	let buffer: ClineMessage[] = []

	// Keep only the latest resolved todo update in each user turn so intermediate updates
	// update the checklist in place instead of cluttering the timeline. The turn's anchor
	// ts doubles as the checklist identity: it barely moves while the todos change, so the
	// row is not unmounted and remounted (losing expanded state) on every update.
	const keepTodoIndices = new Set<number>()
	const checklistKeys = new Map<number, string>()
	const supersededRunSubagentsAskIndices = new Set<number>()
	let latestTodoInTurn: number | null = null
	let lastRunSubagentsAskIndex: number | null = null
	let turnAnchorTs = messages[0]?.ts ?? 0
	let hasPendingTodoAsk = false

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]
		const isTail = i === messages.length - 1
		if (isUserTurnStart(msg)) {
			if (latestTodoInTurn !== null) {
				keepTodoIndices.add(latestTodoInTurn)
				checklistKeys.set(latestTodoInTurn, `todo-turn-${turnAnchorTs}`)
				latestTodoInTurn = null
			}
			lastRunSubagentsAskIndex = null
			turnAnchorTs = msg.ts
			continue
		}
		const payloadTool = getToolPayload(msg)?.tool
		if (payloadTool === "runSubagents") {
			if (msg.type === "ask") {
				lastRunSubagentsAskIndex = i
			} else if (msg.type === "say" && lastRunSubagentsAskIndex !== null) {
				// Hide the frozen initial approval ask once the live progress say row takes over.
				supersededRunSubagentsAskIndices.add(lastRunSubagentsAskIndex)
				lastRunSubagentsAskIndex = null
			}
		}
		if (payloadTool === "updateTodoList") {
			if (isTail && options.hasPendingApproval && msg.type === "ask" && !msg.isAnswered) {
				hasPendingTodoAsk = true
			} else {
				latestTodoInTurn = i
			}
		}
	}
	if (latestTodoInTurn !== null) {
		keepTodoIndices.add(latestTodoInTurn)
		checklistKeys.set(latestTodoInTurn, `todo-turn-${turnAnchorTs}`)
	}

	const flushBuffer = (isEndOfList: boolean) => {
		if (buffer.length === 0) return

		const meaningfulCount = countMeaningfulSteps(buffer)
		const hasOnlyBookkeeping = buffer.every((m) => m.type === "say" && m.say === "api_req_started")

		if (hasOnlyBookkeeping) {
			for (const msg of buffer) {
				// Keep an active in-flight spinner at the tail or failed/cancelled rows;
				// drop silent completed API Request rows so "$0.00xx" headers don't spam the feed.
				if (!isSilentApiReqBookkeeping(msg) || (isEndOfList && options.isStreaming)) {
					result.push(msg)
				}
			}
			buffer = []
			return
		}

		const isReasoningOnlyRun = buffer.every(
			(m) => (m.type === "say" && m.say === "reasoning") || isSilentApiReqBookkeeping(m),
		)

		if (meaningfulCount < 1 || (buffer.length < 2 && isReasoningOnlyRun)) {
			for (const msg of buffer) {
				result.push(msg)
			}
			buffer = []
			return
		}

		const first = buffer[0]
		const last = buffer[buffer.length - 1]
		const isActive = isEndOfList && (options.isStreaming || Boolean(last.partial))

		result.push({
			kind: "step_group",
			ts: first.ts,
			endTs: last.ts,
			type: "say",
			messages: buffer,
			isActive,
		})
		buffer = []
	}

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]
		const isTail = i === messages.length - 1

		if (supersededRunSubagentsAskIndices.has(i)) {
			continue
		}

		if (isResolvedTodoUpdate(msg, { isTail, hasPendingApproval: options.hasPendingApproval })) {
			if (keepTodoIndices.has(i)) {
				flushBuffer(false)
				const todos = getToolPayload(msg)?.todos ?? []
				if (todos.length > 0) {
					result.push({
						kind: "todo_checklist",
						ts: msg.ts,
						todos,
						key: checklistKeys.get(i) ?? `todo-turn-${turnAnchorTs}`,
					})
				}
			}
			continue
		}

		if (isGroupableStepMessage(msg, { isTail, hasPendingApproval: options.hasPendingApproval })) {
			buffer.push(msg)
		} else {
			flushBuffer(false)
			result.push(msg)
		}
	}
	flushBuffer(true)

	// Subtasks seeded with initial `currentTaskTodos` before any `updateTodoList` message arrives.
	if (keepTodoIndices.size === 0 && !hasPendingTodoAsk && options.latestTodos && options.latestTodos.length > 0) {
		const insertAt = messages[0] ? 1 : 0
		result.splice(insertAt, 0, {
			kind: "todo_checklist",
			ts: (messages[0]?.ts ?? 0) + 1,
			todos: options.latestTodos,
			key: `todo-seed-${messages[0]?.ts ?? 0}`,
		})
	}

	// Suppress a redundant assistant `say: "text"` bubble directly before `completion_result`
	// when the model echoed the same final summary both before and inside `attempt_completion`.
	const duplicateIndices = new Set<number>()
	for (let i = 0; i < result.length; i++) {
		const item = result[i]
		if (!isCompletionItem(item)) {
			continue
		}
		for (let j = i - 1; j >= 0; j--) {
			const prev = result[j]
			if (
				!isStepGroupItem(prev) &&
				!isTodoChecklistItem(prev) &&
				prev.type === "say" &&
				prev.say === "api_req_started"
			) {
				continue
			}
			if (
				!isStepGroupItem(prev) &&
				!isTodoChecklistItem(prev) &&
				prev.type === "say" &&
				prev.say === "text" &&
				!prev.partial &&
				prev.text &&
				isDuplicateCompletionText(prev.text, item.text!)
			) {
				duplicateIndices.add(j)
			}
			break
		}
	}

	return duplicateIndices.size > 0 ? result.filter((_, idx) => !duplicateIndices.has(idx)) : result
}
