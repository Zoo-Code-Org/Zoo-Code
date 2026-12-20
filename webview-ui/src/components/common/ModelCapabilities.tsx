import { Brain, Check, Database, Image, Info, Wrench, X } from "lucide-react"

import { type ModelInfo } from "@roo-code/types"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { formatLargeNumber } from "@src/utils/format"

export interface ModelReasoningSummary {
	supported: boolean
	shortHint: string | null
	levelsLabel?: string
}

/**
 * Summarizes reasoning capabilities from `ModelInfo` for compact inline rows
 * and detailed capability hover tooltips.
 */
export function getModelReasoningSummary(info?: ModelInfo): ModelReasoningSummary {
	const supports = info?.supportsReasoningEffort

	if (Array.isArray(supports)) {
		const levels = supports.filter((level) => level !== "disable" && level !== "none")
		if (levels.length === 0) {
			return { supported: false, shortHint: null }
		}
		return {
			supported: true,
			shortHint: levels.length > 2 ? `${levels[0]}…${levels[levels.length - 1]}` : levels.join("/"),
			levelsLabel: levels.join(", "),
		}
	}

	if (supports === true || info?.supportsReasoningBinary || info?.supportsReasoningBudget) {
		return { supported: true, shortHint: "" }
	}

	return { supported: false, shortHint: null }
}

/**
 * Compact inline capability icons displayed inside model dropdown rows.
 */
export function ModelCapabilityIcons({
	modelInfo,
	showFallbackInfo = false,
}: {
	modelInfo?: ModelInfo
	showFallbackInfo?: boolean
}) {
	if (!modelInfo) {
		return null
	}

	const reasoning = getModelReasoningSummary(modelInfo)
	const showAny =
		modelInfo.supportsImages ||
		reasoning.supported ||
		modelInfo.supportsPromptCache ||
		modelInfo.supportsToolCalling === false

	if (!showAny && !showFallbackInfo) {
		return null
	}

	return (
		<span aria-hidden="true" className="inline-flex shrink-0 items-center gap-1.5 opacity-80">
			{modelInfo.supportsImages && <Image className="size-3.5 shrink-0" data-testid="model-cap-images" />}
			{reasoning.supported && <Brain className="size-3.5 shrink-0" data-testid="model-cap-reasoning" />}
			{modelInfo.supportsPromptCache && <Database className="size-3.5 shrink-0" data-testid="model-cap-cache" />}
			{modelInfo.supportsToolCalling === false && (
				<Wrench className="size-3.5 shrink-0 text-vscode-errorForeground" data-testid="model-cap-no-tools" />
			)}
			{!showAny && showFallbackInfo && (
				<Info className="size-3 shrink-0 opacity-45 hover:opacity-100" data-testid="model-cap-info" />
			)}
		</span>
	)
}

function CapabilityLine({ supported, icon: Icon, label }: { supported: boolean; icon: typeof Image; label: string }) {
	return (
		<div className="flex items-center gap-1.5 text-[11px] leading-tight">
			<Icon className="size-3 shrink-0 opacity-75" />
			{supported ? (
				<Check className="size-3 shrink-0 text-vscode-testing-iconPassed" />
			) : (
				<X className="size-3 shrink-0 text-vscode-descriptionForeground opacity-60" />
			)}
			<span className={supported ? "text-vscode-foreground" : "text-vscode-descriptionForeground opacity-80"}>
				{label}
			</span>
		</div>
	)
}

/**
 * Rich hover tooltip body detailing what a model supports (context, images,
 * reasoning efforts, prompt cache, and explicit tool-calling support).
 */
export function ModelCapabilityTooltipContent({ modelId, modelInfo }: { modelId: string; modelInfo?: ModelInfo }) {
	const { t } = useAppTranslation()

	if (!modelInfo) {
		return null
	}

	const reasoning = getModelReasoningSummary(modelInfo)
	const title = modelInfo.displayName ?? modelId
	const hasSeparateId = Boolean(modelInfo.displayName && modelInfo.displayName !== modelId)

	const limitParts: string[] = []
	if (typeof modelInfo.contextWindow === "number" && modelInfo.contextWindow > 0) {
		limitParts.push(`${formatLargeNumber(modelInfo.contextWindow, t)} ${t("chat:modelSelector.contextShort")}`)
	}
	if (typeof modelInfo.maxTokens === "number" && modelInfo.maxTokens > 0) {
		limitParts.push(`${formatLargeNumber(modelInfo.maxTokens, t)} ${t("chat:modelSelector.outputShort")}`)
	}

	const reasoningLabel = reasoning.supported
		? reasoning.levelsLabel
			? `${t("chat:modelSelector.reasoningSupported")} (${reasoning.levelsLabel})`
			: t("chat:modelSelector.reasoningSupported")
		: t("chat:modelSelector.reasoningNotSupported")

	return (
		<div className="flex flex-col gap-2 p-0.5" data-testid="model-capability-tooltip">
			<div className="flex flex-col gap-0.5">
				<span className="font-medium text-xs text-vscode-foreground break-words">{title}</span>
				{hasSeparateId && (
					<span className="text-[10px] text-vscode-descriptionForeground font-mono break-all">{modelId}</span>
				)}
				{limitParts.length > 0 && (
					<span className="text-[11px] text-vscode-descriptionForeground">{limitParts.join(" · ")}</span>
				)}
			</div>
			<div className="flex flex-col gap-1 border-t border-vscode-dropdown-border/60 pt-1">
				<CapabilityLine
					supported={Boolean(modelInfo.supportsImages)}
					icon={Image}
					label={
						modelInfo.supportsImages
							? t("chat:modelSelector.imagesSupported")
							: t("chat:modelSelector.imagesNotSupported")
					}
				/>
				<CapabilityLine supported={reasoning.supported} icon={Brain} label={reasoningLabel} />
				<CapabilityLine
					supported={Boolean(modelInfo.supportsPromptCache)}
					icon={Database}
					label={
						modelInfo.supportsPromptCache
							? t("chat:modelSelector.cacheSupported")
							: t("chat:modelSelector.cacheNotSupported")
					}
				/>
				{modelInfo.supportsToolCalling !== undefined && (
					<CapabilityLine
						supported={modelInfo.supportsToolCalling}
						icon={Wrench}
						label={
							modelInfo.supportsToolCalling
								? t("chat:modelSelector.toolsSupported")
								: t("chat:modelSelector.toolsNotSupported")
						}
					/>
				)}
			</div>
		</div>
	)
}
