import { Anthropic } from "@anthropic-ai/sdk"

import type { ModelInfo, ProviderSettings, ReasoningEffortExtended } from "@roo-code/types"

export interface AutoReasoningInput {
	apiConfiguration?: Pick<ProviderSettings, "enableReasoningEffort" | "reasoningEffort">
	modelInfo?: Pick<ModelInfo, "supportsReasoningEffort" | "requiredReasoningEffort" | "reasoningEffort">
	mode?: string
	messages: Anthropic.Messages.MessageParam[]
}

const DEEP_MODES = new Set(["architect", "debug", "orchestrator"])

const COMPLEX_TASK_RE =
	/(?:^|[^\p{L}\p{N}_])(plan|architect\w*|design|debug\w*|diagnos\w*|investigat\w*|refactor\w*|optimi[sz]\w*|migrat\w*|security|subagent\w*|race\s+condition|memory\s+leak|stack\s*trace|why\s+(?:does|is|are|did)|почин\w*|баг\w*|ошибк\w*|план\w*|архитектур\w*|спроект\w*|дебаг\w*|отлад\w*|разобра\w*|разбер\w*|почему|оптимиз\w*|рефактор\w*|миграц\w*|падает|зависа\w*|утечк\w*)(?=$|[^\p{L}\p{N}_])/iu

const TOOL_ERROR_RE =
	/(?:"status"\s*:\s*"error"|The tool execution failed|HTTP Status:\s*[45]\d\d|exit\s+code\s*:?\s*[1-9]\d*|Command failed|Traceback \(most recent call last\):|^Error\s+executing\b)/im

const RETRY_ERROR_PROMPT_RE = /^\[ERROR\]\s+(?:You did not use a tool\b|Please retry\b)/im

const LOW_PRIORITY_LEVELS: readonly ReasoningEffortExtended[] = ["low", "minimal", "medium", "high"]
const MEDIUM_PRIORITY_LEVELS: readonly ReasoningEffortExtended[] = ["medium", "low", "high", "minimal"]
const HIGH_FLOOR_PRIORITY_LEVELS: readonly ReasoningEffortExtended[] = ["medium", "high", "low", "minimal"]
const HIGH_PRIORITY_LEVELS: readonly ReasoningEffortExtended[] = ["high", "medium", "xhigh", "max", "low"]

function stripWrapperTags(text: string): string {
	return text
		.replace(/<environment_details>[\s\S]*?<\/environment_details>/gi, " ")
		.replace(/<reminders>[\s\S]*?<\/reminders>/gi, " ")
		.replace(/<workspace_diagnostics>[\s\S]*?<\/workspace_diagnostics>/gi, " ")
		.replace(/<git_working_state>[\s\S]*?<\/git_working_state>/gi, " ")
		.replace(/<git_commit\b[^>]*>[\s\S]*?<\/git_commit>/gi, " ")
		.replace(/<terminal_output>[\s\S]*?<\/terminal_output>/gi, " ")
		.replace(/<command\b[^>]*>[\s\S]*?<\/command>/gi, " ")
		.trim()
}

function isMentionAttachmentBlock(text: string): boolean {
	return text.startsWith("[read_file for ")
}

function extractMessageText(content: Anthropic.Messages.MessageParam["content"]): string {
	if (typeof content === "string") {
		const cleaned = stripWrapperTags(content)
		return isMentionAttachmentBlock(cleaned) ? "" : cleaned
	}
	if (!Array.isArray(content)) {
		return ""
	}
	const parts: string[] = []
	for (const block of content) {
		if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
			const cleaned = stripWrapperTags(String(block.text ?? ""))
			if (cleaned && !isMentionAttachmentBlock(cleaned)) {
				parts.push(cleaned)
			}
		}
	}
	return parts.join("\n")
}

function hasToolResultBlocks(content: Anthropic.Messages.MessageParam["content"]): boolean {
	return (
		Array.isArray(content) &&
		content.some((block) => block && typeof block === "object" && "type" in block && block.type === "tool_result")
	)
}

function hasToolResultError(content: Anthropic.Messages.MessageParam["content"]): boolean {
	if (!Array.isArray(content)) {
		return false
	}
	for (const block of content) {
		if (!block || typeof block !== "object" || !("type" in block) || block.type !== "tool_result") {
			continue
		}
		if ("is_error" in block && block.is_error === true) {
			return true
		}
		const text =
			typeof block.content === "string"
				? block.content
				: Array.isArray(block.content)
					? block.content
							.map((c) => (c && typeof c === "object" && "text" in c ? String(c.text ?? "") : ""))
							.join("\n")
					: ""
		if (TOOL_ERROR_RE.test(text)) {
			return true
		}
	}
	return false
}

function clampAdaptiveLevel(
	target: "low" | "medium" | "high" | "high_floor",
	supportsReasoningEffort: ModelInfo["supportsReasoningEffort"],
): ReasoningEffortExtended | undefined {
	if (!supportsReasoningEffort) {
		return undefined
	}
	if (!Array.isArray(supportsReasoningEffort)) {
		return target === "high_floor" ? "medium" : target
	}
	const allowed = supportsReasoningEffort.filter((level) => level !== "disable" && level !== "none")
	if (allowed.length === 0) {
		return undefined
	}
	const allowedSet = new Set<string>(allowed)
	const candidates =
		target === "low"
			? LOW_PRIORITY_LEVELS
			: target === "medium"
				? MEDIUM_PRIORITY_LEVELS
				: target === "high_floor"
					? HIGH_FLOOR_PRIORITY_LEVELS
					: HIGH_PRIORITY_LEVELS
	for (const candidate of candidates) {
		if (allowedSet.has(candidate)) {
			return candidate
		}
	}
	return allowed[0] as ReasoningEffortExtended
}

/**
 * Resolves an automatic `reasoning_effort` (`"low"` vs `"high"`) when the user
 * left reasoning on `Auto` — no explicit effort stored and reasoning not turned off.
 * Explicit user overrides return `undefined` so provider/profile settings always
 * take precedence.
 */
export function resolveAdaptiveReasoningEffort({
	apiConfiguration,
	modelInfo,
	mode,
	messages,
}: AutoReasoningInput): ReasoningEffortExtended | undefined {
	if (apiConfiguration?.reasoningEffort || apiConfiguration?.enableReasoningEffort === false) {
		return undefined
	}
	if (!modelInfo?.supportsReasoningEffort) {
		return undefined
	}

	if (mode && DEEP_MODES.has(mode)) {
		return clampAdaptiveLevel("high", modelInfo.supportsReasoningEffort)
	}

	// Scan only the active user turn (from the last human-authored user message onward).
	let lastUserPromptIndex = -1
	let promptText = ""
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]
		if (msg.role === "user" && !hasToolResultBlocks(msg.content)) {
			lastUserPromptIndex = i
			promptText = extractMessageText(msg.content)
			break
		}
	}

	let toolTurnsInCurrentTurn = 0
	let sawToolError = false
	const scanFrom = lastUserPromptIndex >= 0 ? lastUserPromptIndex + 1 : 0
	for (let i = scanFrom; i < messages.length; i++) {
		const msg = messages[i]
		if (msg.role === "user" && hasToolResultBlocks(msg.content)) {
			toolTurnsInCurrentTurn++
			if (hasToolResultError(msg.content)) {
				sawToolError = true
				break
			}
		}
	}

	const nonEmptyLines = promptText ? promptText.split(/\r?\n/).filter((line) => line.trim().length > 0).length : 0
	const hasCodeFence = promptText.includes("```")
	const isRetryPrompt = RETRY_ERROR_PROMPT_RE.test(promptText)
	const hasHighDefaultFloor = modelInfo.reasoningEffort === "high" || modelInfo.reasoningEffort === "max"

	let target: "low" | "medium" | "high" | "high_floor" = hasHighDefaultFloor ? "high_floor" : "low"
	if (
		sawToolError ||
		isRetryPrompt ||
		COMPLEX_TASK_RE.test(promptText) ||
		toolTurnsInCurrentTurn >= 10 ||
		promptText.length >= 600 ||
		nonEmptyLines >= 8
	) {
		target = "high"
	} else if (
		!hasHighDefaultFloor &&
		(toolTurnsInCurrentTurn >= 5 || promptText.length >= 260 || nonEmptyLines >= 4 || hasCodeFence)
	) {
		target = "medium"
	}

	return clampAdaptiveLevel(target, modelInfo.supportsReasoningEffort)
}

/**
 * Merges adaptive `Auto` reasoning metadata into provider settings only when
 * the caller has neither selected an explicit effort nor disabled reasoning.
 */
export function applyAdaptiveReasoningMetadata(
	settings: ProviderSettings,
	metadata?: { reasoningEffort?: ReasoningEffortExtended },
): ProviderSettings {
	if (
		metadata?.reasoningEffort &&
		settings.reasoningEffort === undefined &&
		settings.enableReasoningEffort !== false
	) {
		return { ...settings, reasoningEffort: metadata.reasoningEffort }
	}
	return settings
}
