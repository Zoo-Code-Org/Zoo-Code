import { Anthropic } from "@anthropic-ai/sdk"

import type { ModelInfo, ProviderSettings, ReasoningEffortExtended } from "@roo-code/types"

export interface AutoReasoningInput {
	apiConfiguration?: Pick<ProviderSettings, "enableReasoningEffort" | "reasoningEffort" | "modelMaxThinkingTokens">
	modelInfo?: Pick<
		ModelInfo,
		| "supportsReasoningEffort"
		| "requiredReasoningEffort"
		| "reasoningEffort"
		| "supportsReasoningBudget"
		| "requiredReasoningBudget"
	>
	mode?: string
	messages: Anthropic.Messages.MessageParam[]
}

const DEEP_MODES = new Set(["architect", "debug", "orchestrator"])

const COMPLEX_TASK_RE =
	/(?:^|[^\p{L}\p{N}_])(plan[\p{L}\p{N}_]*|architect[\p{L}\p{N}_]*|design|debug[\p{L}\p{N}_]*|diagnos[\p{L}\p{N}_]*|investigat[\p{L}\p{N}_]*|refactor[\p{L}\p{N}_]*|optimi[sz][\p{L}\p{N}_]*|migrat[\p{L}\p{N}_]*|security|subagent[\p{L}\p{N}_]*|race\s+condition|memory\s+leak|stack\s*trace|why\s+(?:does|is|are|did)|почин[\p{L}\p{N}_]*|баг[\p{L}\p{N}_]*|ошибк[\p{L}\p{N}_]*|план[\p{L}\p{N}_]*|архитектур[\p{L}\p{N}_]*|спроект[\p{L}\p{N}_]*|дебаг[\p{L}\p{N}_]*|отлад[\p{L}\p{N}_]*|разобра[\p{L}\p{N}_]*|разбер[\p{L}\p{N}_]*|почему|оптимиз[\p{L}\p{N}_]*|рефактор[\p{L}\p{N}_]*|миграц[\p{L}\p{N}_]*|падает|зависа[\p{L}\p{N}_]*|утечк[\p{L}\p{N}_]*)(?=$|[^\p{L}\p{N}_])/iu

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
	const supportsEffort = Boolean(modelInfo?.supportsReasoningEffort)
	const supportsAdaptiveBudget =
		Boolean(modelInfo?.supportsReasoningBudget) &&
		apiConfiguration?.modelMaxThinkingTokens === undefined &&
		(Boolean(modelInfo?.requiredReasoningBudget) || apiConfiguration?.enableReasoningEffort === true)

	if (!supportsEffort && !supportsAdaptiveBudget) {
		return undefined
	}

	const levelSupport = modelInfo?.supportsReasoningEffort || supportsAdaptiveBudget

	if (mode && DEEP_MODES.has(mode)) {
		return clampAdaptiveLevel("high", levelSupport)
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
	const hasHighDefaultFloor = modelInfo?.reasoningEffort === "high" || modelInfo?.reasoningEffort === "max"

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

	return clampAdaptiveLevel(target, levelSupport)
}

const ADAPTIVE_THINKING_BUDGETS: Record<string, number> = {
	none: 1024,
	minimal: 2048,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 16384,
	max: 16384,
}

/**
 * Maps an adaptive `Auto` effort tier onto a token thinking budget, clamped
 * to the caller's minimum token threshold and 80% of `maxTokens`.
 */
export function resolveAdaptiveThinkingBudget(
	effort: ReasoningEffortExtended | undefined,
	maxTokens: number | undefined,
	minTokens: number = 1024,
): number | undefined {
	if (!effort) {
		return undefined
	}
	const base = ADAPTIVE_THINKING_BUDGETS[effort]
	if (base === undefined) {
		return undefined
	}
	const ceiling = maxTokens && maxTokens > 0 ? Math.max(minTokens, Math.floor(maxTokens * 0.8)) : Infinity
	return Math.max(minTokens, Math.min(base, ceiling))
}

/**
 * Scales hybrid thinking budgets on `Auto` when `modelMaxThinkingTokens` is unset.
 */
export function applyAdaptiveThinkingBudget(
	settings: ProviderSettings,
	model: Pick<ModelInfo, "supportsReasoningBudget" | "requiredReasoningBudget">,
	metadata: { reasoningEffort?: ReasoningEffortExtended } | undefined,
	maxTokens: number | undefined,
	currentBudget: number | undefined,
	minTokens: number = 1024,
): number | undefined {
	if (
		settings.modelMaxThinkingTokens === undefined &&
		metadata?.reasoningEffort &&
		model.supportsReasoningBudget &&
		(model.requiredReasoningBudget || settings.enableReasoningEffort === true)
	) {
		return resolveAdaptiveThinkingBudget(metadata.reasoningEffort, maxTokens, minTokens) ?? currentBudget
	}
	return currentBudget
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
