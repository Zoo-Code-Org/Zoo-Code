import type { Anthropic } from "@anthropic-ai/sdk"
import type { ProviderSettings } from "@roo-code/types"
import { modelIdKeysByProvider } from "@roo-code/types"

/**
 * Opt-in per-turn model routing (Stage 3).
 *
 * Routing NEVER activates from the configured model alone: it only applies
 * when the profile explicitly sets `modelRoutingCheapModelId`. The strong
 * tier falls back to the user-configured model, so an explicit UI choice is
 * never silently replaced with a different strong model.
 */
export type ModelRoutingTier = "cheap" | "strong"

const STRONG_MODES = new Set(["debug", "orchestrator"])
const COMPLEX_TASK_RE =
	/\b(refactor|migration|migrate|architecture|redesign|security|performance|race condition|deadlock|concurrency|distributed|rewrite)\b/i

export interface ModelRoutingSettings {
	modelRoutingCheapModelId?: string
	modelRoutingStrongModelId?: string
}

export function isModelRoutingEnabled(settings: ProviderSettings): boolean {
	return Boolean((settings as ProviderSettings & ModelRoutingSettings).modelRoutingCheapModelId?.trim())
}

function extractText(content: Anthropic.Messages.MessageParam["content"]): string {
	if (typeof content === "string") {
		return content
	}
	if (Array.isArray(content)) {
		return content
			.map((block) => ("type" in block && block.type === "text" && "text" in block ? String(block.text) : ""))
			.join("\n")
	}
	return ""
}

export function classifyModelTier(input: {
	messages?: Anthropic.Messages.MessageParam[]
	mode?: string
	didToolFailInCurrentTurn?: boolean
	retryAttempt?: number
}): ModelRoutingTier {
	if (input.didToolFailInCurrentTurn || (input.retryAttempt ?? 0) > 0) {
		return "strong"
	}
	if (input.mode && STRONG_MODES.has(input.mode)) {
		return "strong"
	}
	// Classify on the latest user ask only: whole-history length grows
	// monotonically and would pin every long task to the strong tier.
	const lastUserMessage = [...(input.messages ?? [])].reverse().find((m) => m.role === "user")
	const text = lastUserMessage ? extractText(lastUserMessage.content) : ""
	if (text.length > 4000 || COMPLEX_TASK_RE.test(text)) {
		return "strong"
	}
	return "cheap"
}

/**
 * Returns a copy of the profile with the routed model ID written to the
 * provider's model-ID key, or undefined when routing is not configured or
 * the routed model already equals the configured one (no rebuild needed).
 * The strong tier without an explicit strong model resolves to the
 * configured model ID (also undefined), so callers switching tiers back to
 * "strong" rebuild from the base profile unchanged.
 */
export function resolveRoutedModelConfig<T extends ProviderSettings>(
	settings: T,
	tier: ModelRoutingTier,
): T | undefined {
	const routing = settings as T & ModelRoutingSettings
	const cheapId = routing.modelRoutingCheapModelId?.trim()
	if (!cheapId) {
		return undefined
	}
	const provider = settings.apiProvider as keyof typeof modelIdKeysByProvider | undefined
	const key = provider ? modelIdKeysByProvider[provider] : undefined
	if (!key) {
		return undefined
	}
	const record = settings as unknown as Record<string, unknown>
	const baseId = typeof record[key] === "string" ? (record[key] as string) : undefined
	const routedId = tier === "cheap" ? cheapId : (routing.modelRoutingStrongModelId?.trim() ?? baseId)
	if (!routedId || record[key] === routedId) {
		return undefined
	}
	return { ...settings, [key]: routedId } as T
}
