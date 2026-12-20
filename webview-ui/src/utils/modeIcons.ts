import { Bug, Code2, DraftingCompass, MessageCircleQuestion, Sparkles, Workflow, type LucideIcon } from "lucide-react"

// Built-in modes ship emoji in their stored names. Use real icons instead and
// localize their labels; anything unknown (a user's own mode) keeps its name.
export const BUILT_IN_MODE_ICONS: Record<string, LucideIcon> = {
	auto: Sparkles,
	architect: DraftingCompass,
	code: Code2,
	ask: MessageCircleQuestion,
	debug: Bug,
	orchestrator: Workflow,
}

// eslint-disable-next-line no-misleading-character-class
const EMOJI_PREFIX = /^\p{Extended_Pictographic}[\uFE0F\u200D\u20E3]*\s*/u

export const stripLeadingModeEmoji = (value: string) => value.replace(EMOJI_PREFIX, "")

export const getModeIcon = (slug: string): LucideIcon => BUILT_IN_MODE_ICONS[slug] ?? Sparkles
