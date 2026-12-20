import React from "react"
import { Fzf } from "fzf"
import { Check, ChevronRight, Cpu, Gauge, Network, Pin, Terminal, X } from "lucide-react"
import { RiGrokAiFill, RiOpenaiFill, RiZhipuAiFill } from "react-icons/ri"
import {
	SiAnthropic,
	SiDeepseek,
	SiGithubcopilot,
	SiGoogle,
	SiGooglecloud,
	SiGooglegemini,
	SiMeta,
	SiMinimax,
	SiMistralai,
	SiMoonshotai,
	SiNvidia,
	SiOllama,
	SiOpenrouter,
	SiQwen,
	SiVercel,
	SiXiaomi,
} from "react-icons/si"

import {
	type ProviderSettings,
	type ProviderName,
	type ModelInfo,
	providerIdentifiers,
	isRetiredProvider,
} from "@roo-code/types"

import { cn } from "@/lib/utils"
import { enabledSelectorTriggerClassName, selectorTriggerClassName } from "@/components/ui/selectorTriggerStyles"
import { useRooPortal } from "@/components/ui/hooks/useRooPortal"
import { useProviderUsage } from "@/components/ui/hooks/useProviderUsage"
import { useRouterModels } from "@/components/ui/hooks/useRouterModels"
import { useSelectedModel } from "@/components/ui/hooks/useSelectedModel"
import { Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@/components/ui"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"
import { formatLargeNumber } from "@/utils/format"
import { useExtensionState } from "@/context/ExtensionStateContext"
import {
	isStaticModelProvider,
	getStaticModelsForProvider,
	getProviderModelConfig,
	handleModelChangeSideEffects,
} from "@/components/settings/utils/providerModelConfig"
import { filterModels } from "@/components/settings/utils/organizationFilters"

import { IconButton } from "./IconButton"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"
import {
	getModelReasoningSummary,
	ModelCapabilityIcons,
	ModelCapabilityTooltipContent,
} from "@/components/common/ModelCapabilities"

const providerIcons: Partial<Record<ProviderName, React.ElementType<{ className?: string }>>> = {
	[providerIdentifiers.anthropic]: SiAnthropic,
	[providerIdentifiers.commandCode]: Terminal,
	[providerIdentifiers.deepseek]: SiDeepseek,
	[providerIdentifiers.gemini]: SiGooglegemini,
	[providerIdentifiers.githubCopilot]: SiGithubcopilot,
	[providerIdentifiers.mimo]: SiXiaomi,
	[providerIdentifiers.mistral]: SiMistralai,
	[providerIdentifiers.ollama]: SiOllama,
	[providerIdentifiers.openai]: Network,
	[providerIdentifiers.openaiCodex]: RiOpenaiFill,
	[providerIdentifiers.openaiNative]: RiOpenaiFill,
	[providerIdentifiers.openrouter]: SiOpenrouter,
	[providerIdentifiers.qwenCode]: SiQwen,
	[providerIdentifiers.vercelAiGateway]: SiVercel,
	[providerIdentifiers.vertex]: SiGooglecloud,
	[providerIdentifiers.zooGateway]: Network,
}

const modelFamilies = [
	{ name: "gemini", pattern: /^(?:google[ :.-]+)?gemini(?:\b|_)/i, icon: SiGooglegemini },
	{ name: "gemma", pattern: /^(?:google[ :.-]+)?gemma(?:\b|_)/i, icon: SiGoogle },
	{ name: "claude", pattern: /^(?:anthropic|claude)(?:\b|_)/i, icon: SiAnthropic },
	{ name: "openai", pattern: /^(?:openai|gpt|chatgpt|codex|o[134])(?:\b|_)/i, icon: RiOpenaiFill },
	{ name: "deepseek", pattern: /^deepseek(?:\b|_)/i, icon: SiDeepseek },
	{ name: "qwen", pattern: /^(?:qwen\d*|qwq|alibaba|tongyi)(?:\b|_)/i, icon: SiQwen },
	{
		name: "mistral",
		pattern: /^(?:mistral(?:ai)?|mixtral|codestral|devstral|ministral)(?:\b|_)/i,
		icon: SiMistralai,
	},
	{ name: "llama", pattern: /^(?:meta(?:-llama)?|llama\d*)(?:\b|_)/i, icon: SiMeta },
	{ name: "grok", pattern: /^(?:x-ai|xai|grok)(?:\b|_)/i, icon: RiGrokAiFill },
	{ name: "kimi", pattern: /^(?:moonshot(?:ai)?|kimi)(?:\b|_)/i, icon: SiMoonshotai },
	{ name: "glm", pattern: /^(?:z-ai|zai|zhipu(?:ai)?|glm\d*)(?:\b|_)/i, icon: RiZhipuAiFill },
	{ name: "minimax", pattern: /^minimax(?:\b|_)/i, icon: SiMinimax },
	{ name: "mimo", pattern: /^(?:mimo|xiaomi)(?:\b|_)/i, icon: SiXiaomi },
	{ name: "nemotron", pattern: /^(?:nvidia|nemotron)(?:\b|_)/i, icon: SiNvidia },
] as const

function ModelIcon({
	modelId,
	displayName,
	provider,
}: {
	modelId?: string
	displayName?: string
	provider?: ProviderName
}) {
	// An ID can look like "gateway/vendor/model". Prefer the actual model segment over its namespace.
	const candidates = modelId?.trim().split("/").reverse() ?? []
	if (displayName) candidates.push(displayName.trim())
	let family: (typeof modelFamilies)[number] | undefined
	for (const candidate of candidates) {
		family = modelFamilies.find(({ pattern }) => pattern.test(candidate))
		if (family) break
	}
	const Icon = family?.icon ?? (provider && providerIcons[provider]) ?? Cpu
	return (
		<span
			aria-hidden="true"
			data-provider={provider}
			data-model-icon={family?.name ?? provider ?? "generic"}
			className="inline-flex shrink-0">
			<Icon className="size-3.5" />
		</span>
	)
}

const SEARCH_THRESHOLD = 6

function formatResetRemaining(
	t: (key: string, options?: Record<string, unknown>) => string,
	resetAtMs?: number,
	resetText?: string,
): string | undefined {
	if (resetText) return resetText
	if (!resetAtMs) return undefined
	const diffMs = resetAtMs - Date.now()
	if (diffMs <= 0) return t("chat:modelSelector.resetSoon")

	const totalMinutes = Math.max(1, Math.floor(diffMs / 60_000))
	const days = Math.floor(totalMinutes / 1440)
	const hours = Math.floor((totalMinutes % 1440) / 60)
	const minutes = totalMinutes % 60

	if (days > 0) return t("chat:modelSelector.resetInDaysHours", { days, hours })
	if (hours > 0) return t("chat:modelSelector.resetInHoursMinutes", { hours, minutes })
	return t("chat:modelSelector.resetInMinutes", { minutes })
}

function UsageRing({ percent }: { percent: number }) {
	const clamped = Math.max(0, Math.min(100, percent))
	const radius = 6
	const circumference = 2 * Math.PI * radius
	const strokeDashoffset = circumference * (1 - clamped / 100)
	const strokeColor =
		clamped >= 50
			? "var(--vscode-charts-green, #3fb950)"
			: clamped >= 20
				? "var(--vscode-charts-yellow, #d29922)"
				: "var(--vscode-charts-red, #f85149)"

	return (
		<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" className="shrink-0 -rotate-90">
			<circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="2" />
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				stroke={strokeColor}
				strokeWidth="2"
				strokeDasharray={circumference}
				strokeDashoffset={strokeDashoffset}
				strokeLinecap="round"
			/>
		</svg>
	)
}

const BEDROCK_CUSTOM_ARN_MODEL_ID = "custom-arn"

// Providers whose model can only be picked via a bespoke Settings UI
// (freeform text, local model discovery, or a compound vendor/family selector)
// rather than a simple id list.
const UNSUPPORTED_QUICK_PICK_PROVIDERS: ProviderName[] = [
	providerIdentifiers.openai,
	providerIdentifiers.ollama,
	providerIdentifiers.lmstudio,
	providerIdentifiers.vscodeLm,
]

function getModelIdField(provider: ProviderName): string | undefined {
	return getProviderModelConfig(provider)?.field
}

function useModelListForProvider(provider: ProviderName | undefined, apiConfiguration: ProviderSettings) {
	const isStatic = provider ? isStaticModelProvider(provider) : false
	const field = provider ? getModelIdField(provider) : undefined
	const isUnsupported = !provider || !field || UNSUPPORTED_QUICK_PICK_PROVIDERS.includes(provider)
	const isRouterProvider = !isStatic && !isUnsupported
	const fetchesStaticFallbackCatalog =
		(provider === providerIdentifiers.friendli || provider === providerIdentifiers.deepseek) && !isUnsupported

	const routerModels = useRouterModels({ provider, enabled: isRouterProvider || fetchesStaticFallbackCatalog })
	const allRouterModels = routerModels.data
	const routerModelsData = allRouterModels as Record<string, Record<string, ModelInfo>> | undefined
	const isLoading = isRouterProvider && routerModels.isLoading

	return React.useMemo(() => {
		if (!provider || !field || isUnsupported) {
			return { isUnsupported: true as const, field: undefined, models: null, isLoading: false }
		}

		const models = isStatic
			? getStaticModelsForProvider(provider, undefined, apiConfiguration, allRouterModels)
			: (routerModelsData?.[provider] ?? null)

		return { isUnsupported: false as const, field, models, isLoading }
	}, [provider, field, isUnsupported, isStatic, apiConfiguration, allRouterModels, routerModelsData, isLoading])
}

interface ModelSelectorProps {
	apiConfiguration: ProviderSettings
	disabled?: boolean
	title: string
	triggerClassName?: string
	/** Render only the model icon when the toolbar is ultra-narrow. */
	iconOnly?: boolean
}

export const ModelSelector = ({
	apiConfiguration,
	disabled = false,
	title,
	triggerClassName = "",
	iconOnly = false,
}: ModelSelectorProps) => {
	const [open, setOpen] = React.useState(false)
	const [usageOpen, setUsageOpen] = React.useState(false)
	const [manageProfilesOpen, setManageProfilesOpen] = React.useState(false)
	const [searchValue, setSearchValue] = React.useState("")
	const searchInputRef = React.useRef<HTMLInputElement>(null)
	const portalContainer = useRooPortal("roo-portal")
	const { t } = useAppTranslation()
	const {
		organizationAllowList,
		currentApiConfigName,
		listApiConfigMeta,
		pinnedApiConfigs,
		togglePinnedApiConfig,
		pinnedModels,
		togglePinnedModel,
	} = useExtensionState()

	const pinnedProfiles = React.useMemo(
		() => (listApiConfigMeta ?? []).filter((config) => Boolean(pinnedApiConfigs?.[config.id])),
		[listApiConfigMeta, pinnedApiConfigs],
	)

	const providerRaw = apiConfiguration.apiProvider || providerIdentifiers.openrouter
	const provider: ProviderName | undefined = isRetiredProvider(providerRaw) ? undefined : providerRaw

	const { data: providerUsage } = useProviderUsage(apiConfiguration, {
		enabled: open && Boolean(provider),
	})

	const { id: selectedModelId, info: selectedModelInfo } = useSelectedModel(apiConfiguration)
	const { isUnsupported, field, models, isLoading } = useModelListForProvider(provider, apiConfiguration)

	const filteredModelRecord = React.useMemo(
		() => (open ? filterModels(models, provider, organizationAllowList) : null),
		[open, models, provider, organizationAllowList],
	)

	const modelIds = React.useMemo(() => {
		if (!open || !filteredModelRecord) return []
		return Object.entries(filteredModelRecord)
			.filter(([id, info]) => {
				if (id === selectedModelId) return true
				// The host cannot set awsCustomArn, so picking this here would save a model id without an ARN.
				if (id === BEDROCK_CUSTOM_ARN_MODEL_ID) return false
				return !info.deprecated
			})
			.map(([id]) => id)
			.sort((a, b) => a.localeCompare(b))
	}, [open, filteredModelRecord, selectedModelId])

	const searchableItems = React.useMemo(
		() =>
			open
				? modelIds.map((id) => ({
						id,
						searchStr: [id, filteredModelRecord?.[id]?.displayName].filter(Boolean).join(" "),
					}))
				: [],
		[open, modelIds, filteredModelRecord],
	)

	const fzfInstance = React.useMemo(
		() =>
			open && searchableItems.length > 0
				? new Fzf(searchableItems, { selector: (item) => item.searchStr })
				: null,
		[open, searchableItems],
	)

	const filteredModelIds = React.useMemo(() => {
		if (!open) return []
		if (!searchValue || !fzfInstance) return modelIds
		return fzfInstance
			.find(searchValue)
			.slice(0, 80)
			.map((result) => result.item.id)
	}, [open, modelIds, searchValue, fzfInstance])

	const triggerLabel = selectedModelInfo?.displayName ?? selectedModelId ?? ""
	const triggerAriaLabel = triggerLabel ? `${title}: ${triggerLabel}` : title
	const triggerContent = (
		<>
			<ModelIcon modelId={selectedModelId} displayName={selectedModelInfo?.displayName} provider={provider} />
			{!iconOnly && <span className="min-w-0 truncate text-left">{triggerLabel}</span>}
		</>
	)

	const openSettings = React.useCallback(() => {
		vscode.postMessage({ type: "switchTab", tab: "settings" })
		setOpen(false)
	}, [])

	// The host merges this patch into the latest stored profile, so a stale
	// snapshot cannot overwrite newer settings. `null` clears a key.
	const handleModelChange = React.useCallback(
		(modelIdField: string, modelId: string) => {
			if (!provider) return

			const patch: Record<string, unknown> = { [modelIdField]: modelId }
			if (selectedModelInfo?.supportsReasoningEffort) {
				patch.enableReasoningEffort = null
			}

			handleModelChangeSideEffects(provider, modelId, (f, v) => {
				// The host accepts only `null` to clear a key, but the shared helper clears Bedrock fields with "".
				patch[f] = v === undefined || v === "" ? null : v
			})

			vscode.postMessage({
				type: "updateProfileModel",
				text: currentApiConfigName,
				values: { expectedProvider: provider, patch },
			})
		},
		[currentApiConfigName, provider, selectedModelInfo?.supportsReasoningEffort],
	)

	const handleSelect = React.useCallback(
		(modelId: string) => {
			if (!field) return
			if (modelId !== selectedModelId) handleModelChange(field, modelId)
			setOpen(false)
			setSearchValue("")
		},
		[field, handleModelChange, selectedModelId],
	)

	const modelPinKey = React.useCallback((id: string) => `${provider ?? "default"}:${id}`, [provider])

	const { pinnedModelIds, unpinnedModelIds } = React.useMemo(() => {
		const pinned: string[] = []
		const unpinned: string[] = []
		for (const id of filteredModelIds) {
			if (pinnedModels?.[modelPinKey(id)]) {
				pinned.push(id)
			} else {
				unpinned.push(id)
			}
		}
		return { pinnedModelIds: pinned, unpinnedModelIds: unpinned }
	}, [filteredModelIds, modelPinKey, pinnedModels])

	const handleTogglePinModel = React.useCallback(
		(modelId: string) => {
			const key = modelPinKey(modelId)
			togglePinnedModel?.(key)
			vscode.postMessage({ type: "toggleModelPin", text: key })
		},
		[modelPinKey, togglePinnedModel],
	)

	const handleTogglePinProfile = React.useCallback(
		(configId: string) => {
			togglePinnedApiConfig?.(configId)
			vscode.postMessage({ type: "toggleApiConfigPin", text: configId })
		},
		[togglePinnedApiConfig],
	)

	const handleSelectProfile = React.useCallback(
		(configId: string, configName: string) => {
			if (configName !== currentApiConfigName) {
				vscode.postMessage({ type: "loadApiConfigurationById", text: configId })
			}
			setOpen(false)
			setSearchValue("")
		},
		[currentApiConfigName],
	)

	const onClearSearch = React.useCallback(() => {
		setSearchValue("")
		searchInputRef.current?.focus()
	}, [])

	const onOpenChange = React.useCallback((isOpen: boolean) => {
		setOpen(isOpen)
		if (!isOpen) {
			setSearchValue("")
			setUsageOpen(false)
			setManageProfilesOpen(false)
		}
	}, [])

	React.useEffect(() => {
		if (open && searchInputRef.current) {
			searchInputRef.current.focus()
		}
	}, [open])

	const renderModelRow = (modelId: string, isPinned: boolean) => {
		const isSelected = modelId === selectedModelId
		const modelInfo = filteredModelRecord?.[modelId]
		const reasoning = getModelReasoningSummary(modelInfo)
		const parts: string[] = []
		if (typeof modelInfo?.contextWindow === "number" && modelInfo.contextWindow > 0) {
			parts.push(`${formatLargeNumber(modelInfo.contextWindow, t)} ${t("chat:modelSelector.contextShort")}`)
		}
		if (typeof modelInfo?.maxTokens === "number" && modelInfo.maxTokens > 0) {
			parts.push(`${formatLargeNumber(modelInfo.maxTokens, t)} ${t("chat:modelSelector.outputShort")}`)
		}
		if (reasoning.shortHint !== null) {
			parts.push(reasoning.shortHint || t("chat:modelSelector.reasoningSupported"))
		}

		const pinLabel = isPinned ? t("chat:unpin") : t("chat:pin")

		return (
			<div
				key={isPinned ? `pinned:${modelId}` : modelId}
				className={cn(
					"group flex items-center gap-0.5 pr-1.5 hover:bg-vscode-list-hoverBackground",
					isSelected && "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground",
				)}>
				<button
					type="button"
					onClick={() => handleSelect(modelId)}
					aria-current={isSelected ? "true" : undefined}
					className="flex-1 min-w-0 px-3 py-2 text-sm text-left cursor-pointer flex items-center gap-2.5 bg-transparent border-0 text-inherit focus-visible:outline focus-visible:outline-1 focus-visible:outline-vscode-focusBorder"
					data-testid="model-selector-item">
					<ModelIcon modelId={modelId} displayName={modelInfo?.displayName} provider={provider} />
					<div className="flex-1 min-w-0 flex flex-col gap-0.5">
						<div className="flex items-center justify-between gap-2 min-w-0">
							<span data-testid="model-selector-name" className="min-w-0 break-words">
								{modelInfo?.displayName ?? modelId}
							</span>
							{modelInfo && (
								<StandardTooltip
									side="top"
									delay={200}
									maxWidth={280}
									className={chatTriggerTooltipClassName}
									content={<ModelCapabilityTooltipContent modelId={modelId} modelInfo={modelInfo} />}>
									<span
										data-testid="model-selector-caps-trigger"
										className="inline-flex shrink-0 items-center">
										<ModelCapabilityIcons modelInfo={modelInfo} showFallbackInfo />
									</span>
								</StandardTooltip>
							)}
						</div>
						{parts.length > 0 && (
							<div className="min-w-0 break-words text-[11px] leading-tight text-vscode-descriptionForeground opacity-75">
								{parts.join(" · ")}
							</div>
						)}
					</div>
					<Check className={cn("size-4 shrink-0 p-0.5", isSelected ? "opacity-100" : "opacity-0")} />
				</button>
				<button
					type="button"
					data-testid="model-selector-pin-model"
					aria-label={pinLabel}
					title={pinLabel}
					aria-pressed={isPinned}
					onClick={() => handleTogglePinModel(modelId)}
					className={cn(
						"inline-flex size-6 shrink-0 items-center justify-center rounded border-0 bg-transparent cursor-pointer hover:bg-vscode-toolbar-hoverBackground",
						isPinned
							? "text-vscode-focusBorder"
							: "opacity-30 group-hover:opacity-85 hover:!opacity-100 focus-visible:opacity-100",
					)}>
					<Pin className={cn("size-3.5", isPinned && "fill-current")} />
				</button>
			</div>
		)
	}

	const triggerClasses = cn(
		"inline-flex items-center gap-1.5 relative whitespace-nowrap px-1.5 py-1 text-xs",
		selectorTriggerClassName,
		disabled ? "opacity-50 cursor-not-allowed" : enabledSelectorTriggerClassName,
		triggerClassName,
	)

	if (isUnsupported) {
		return (
			<StandardTooltip
				content={t("chat:modelSelector.unsupportedTooltip")}
				className={chatTriggerTooltipClassName}>
				<button
					type="button"
					disabled={disabled}
					data-testid="model-selector-unsupported-trigger"
					onClick={openSettings}
					className={triggerClasses}>
					{triggerContent}
				</button>
			</StandardTooltip>
		)
	}

	const showSearch = modelIds.length > SEARCH_THRESHOLD

	return (
		<Popover open={open} onOpenChange={onOpenChange} data-testid="model-selector-root">
			<StandardTooltip
				open={open ? false : undefined}
				content={triggerLabel ? `${title}: ${triggerLabel}` : title}
				className={chatTriggerTooltipClassName}>
				<PopoverTrigger
					disabled={disabled}
					data-testid="model-selector-trigger"
					aria-label={triggerAriaLabel}
					className={triggerClasses}>
					{triggerContent}
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				data-testid="model-selector-popover"
				align="start"
				side="top"
				sideOffset={4}
				collisionPadding={8}
				container={portalContainer}
				onOpenAutoFocus={(e) => {
					if (!showSearch) e.preventDefault()
				}}
				onCloseAutoFocus={(e) => e.preventDefault()}
				className={cn(
					chatMenuBoundsClassName,
					chatMenuSurfaceClassName,
					"@container/model-menu flex w-[min(26rem,calc(100vw-16px))] flex-col p-0",
				)}>
				<div className="flex min-h-0 w-full flex-col">
					{showSearch ? (
						<div className="relative shrink-0 border-b border-vscode-dropdown-border p-2">
							<input
								aria-label={t("common:ui.search_placeholder")}
								ref={searchInputRef}
								value={searchValue}
								onChange={(e) => setSearchValue(e.target.value)}
								placeholder={t("chat:modelSelector.searchPlaceholder")}
								className="w-full h-8 px-2 py-1 text-xs bg-vscode-input-background text-vscode-input-foreground border border-vscode-input-border rounded focus:outline-0"
								data-testid="model-search-input"
							/>
							{searchValue.length > 0 && (
								<div className="absolute right-4 top-0 bottom-0 flex items-center justify-center">
									<X
										className="text-vscode-input-foreground opacity-50 hover:opacity-100 size-4 p-0.5 cursor-pointer"
										onClick={onClearSearch}
									/>
								</div>
							)}
						</div>
					) : (
						<div className="shrink-0 border-b border-vscode-dropdown-border p-3">
							<p className="m-0 text-xs text-vscode-descriptionForeground">
								{t("chat:modelSelector.description")}
							</p>
						</div>
					)}

					{listApiConfigMeta && listApiConfigMeta.length > 0 && (
						<div
							data-testid="model-selector-pinned-profiles"
							className="shrink-0 border-b border-vscode-dropdown-border px-2.5 py-2 bg-vscode-sideBar-background/30">
							<div className="mb-1.5 flex items-center justify-between gap-2 px-0.5 text-[11px] font-medium text-vscode-descriptionForeground">
								<span className="inline-flex items-center gap-1">
									<Pin className="size-3 shrink-0 opacity-75" />
									<span>{t("chat:modelSelector.pinnedProfiles")}</span>
								</span>
								<button
									type="button"
									data-testid="model-selector-manage-profiles"
									aria-expanded={manageProfilesOpen}
									onClick={() => setManageProfilesOpen((prev) => !prev)}
									className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-vscode-descriptionForeground hover:bg-vscode-list-hoverBackground hover:text-vscode-foreground cursor-pointer border-0 bg-transparent">
									<span>{t("chat:modelSelector.manageProfiles")}</span>
									<ChevronRight
										className={cn("size-3 transition-transform", manageProfilesOpen && "rotate-90")}
									/>
								</button>
							</div>
							{manageProfilesOpen ? (
								<div className="max-h-36 overflow-y-auto space-y-0.5">
									{listApiConfigMeta.map((profile) => {
										const isPinned = Boolean(pinnedApiConfigs?.[profile.id])
										const isActiveProfile = profile.name === currentApiConfigName
										const profileProvider =
											profile.apiProvider && !isRetiredProvider(profile.apiProvider)
												? profile.apiProvider
												: undefined
										return (
											<div
												key={profile.id}
												className={cn(
													"flex items-center gap-1 rounded-md pr-1 hover:bg-vscode-list-hoverBackground",
													isActiveProfile &&
														"bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground",
												)}>
												<button
													type="button"
													onClick={() => handleSelectProfile(profile.id, profile.name)}
													className="flex min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent px-2 py-1 text-left text-xs text-inherit cursor-pointer">
													<ModelIcon modelId={profile.modelId} provider={profileProvider} />
													<span className="truncate font-medium">{profile.name}</span>
													{profile.modelId && (
														<span className="ml-auto truncate text-[10px] opacity-65 max-w-[130px]">
															{profile.modelId}
														</span>
													)}
												</button>
												<button
													type="button"
													data-testid={`model-selector-pin-profile-${profile.id}`}
													aria-label={isPinned ? t("chat:unpin") : t("chat:pin")}
													title={isPinned ? t("chat:unpin") : t("chat:pin")}
													aria-pressed={isPinned}
													onClick={() => handleTogglePinProfile(profile.id)}
													className={cn(
														"inline-flex size-6 shrink-0 items-center justify-center rounded border-0 bg-transparent cursor-pointer hover:bg-vscode-toolbar-hoverBackground",
														isPinned
															? "opacity-100 text-vscode-focusBorder"
															: "opacity-55 hover:opacity-100",
													)}>
													<Pin className={cn("size-3", isPinned && "fill-current")} />
												</button>
											</div>
										)
									})}
								</div>
							) : (
								pinnedProfiles.length > 0 && (
									<div className="flex flex-wrap gap-1.5">
										{pinnedProfiles.map((profile) => {
											const isActiveProfile = profile.name === currentApiConfigName
											const profileProvider =
												profile.apiProvider && !isRetiredProvider(profile.apiProvider)
													? profile.apiProvider
													: undefined
											return (
												<button
													key={profile.id}
													type="button"
													data-testid="model-selector-pinned-profile"
													aria-pressed={isActiveProfile}
													title={
														profile.modelId
															? `${profile.name} · ${profile.modelId}`
															: profile.name
													}
													onClick={() => handleSelectProfile(profile.id, profile.name)}
													className={cn(
														"inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs transition-colors cursor-pointer",
														isActiveProfile
															? "border-vscode-focusBorder/60 bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground font-medium"
															: "border-zoo-composer-menu-border bg-vscode-editor-background/70 text-vscode-foreground hover:bg-vscode-list-hoverBackground",
													)}>
													<ModelIcon modelId={profile.modelId} provider={profileProvider} />
													<span className="truncate max-w-[140px]">{profile.name}</span>
													{isActiveProfile && <Check className="size-3 shrink-0" />}
												</button>
											)
										})}
									</div>
								)
							)}
						</div>
					)}

					<div className="max-h-[300px] min-h-12 overflow-y-auto">
						{isLoading ? (
							<div className="py-2 px-3 text-sm text-vscode-foreground/70" role="status">
								{t("chat:modelSelector.loading")}
							</div>
						) : filteredModelIds.length === 0 ? (
							<div className="py-2 px-3 text-sm text-vscode-foreground/70">
								{t("common:ui.no_results")}
							</div>
						) : (
							<div className="py-1">
								{pinnedModelIds.length > 0 && (
									<div className="border-b border-vscode-dropdown-border/70 pb-1 mb-1">
										<div className="px-3 py-1 text-[11px] font-medium text-vscode-descriptionForeground flex items-center gap-1">
											<Pin className="size-3 shrink-0 opacity-75" />
											<span>{t("chat:modelSelector.pinnedModels")}</span>
										</div>
										{pinnedModelIds.map((modelId) => renderModelRow(modelId, true))}
									</div>
								)}
								{pinnedModelIds.length > 0 && unpinnedModelIds.length > 0 && (
									<div className="px-3 py-1 text-[11px] font-medium text-vscode-descriptionForeground">
										{t("chat:modelSelector.allModels")}
									</div>
								)}
								{unpinnedModelIds.map((modelId) => renderModelRow(modelId, false))}
							</div>
						)}
					</div>

					{providerUsage && providerUsage.limits.length > 0 && (
						<div className="shrink-0 border-t border-vscode-dropdown-border p-1.5">
							<button
								type="button"
								data-testid="model-selector-usage-toggle"
								aria-expanded={usageOpen}
								onClick={() => setUsageOpen((prev) => !prev)}
								className={cn(
									"flex w-full items-center justify-between gap-2 rounded-md border-0 px-2 py-1.5 text-xs text-vscode-foreground cursor-pointer transition-colors",
									usageOpen
										? "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground"
										: "bg-transparent hover:bg-vscode-list-hoverBackground",
								)}>
								<span className="flex items-center gap-2 min-w-0">
									<Gauge className="size-3.5 shrink-0 opacity-85" />
									<span className="truncate">{t("chat:modelSelector.usage")}</span>
								</span>
								<ChevronRight
									className={cn(
										"size-3.5 shrink-0 opacity-70 transition-transform",
										usageOpen && "rotate-90",
									)}
								/>
							</button>
							{usageOpen && (
								<div
									data-testid="model-selector-usage-panel"
									className="mt-1.5 space-y-2 rounded-lg border border-vscode-dropdown-border bg-vscode-editor-background/60 p-2.5 text-xs">
									{providerUsage.title && (
										<div className="font-medium text-vscode-foreground truncate">
											{providerUsage.title}
										</div>
									)}
									{providerUsage.limits.map((item) => {
										const resetLabel = formatResetRemaining(t, item.resetAtMs, item.resetText)
										return (
											<div key={item.id} className="flex items-center justify-between gap-3">
												<div className="min-w-0">
													<div className="text-vscode-foreground truncate">{item.label}</div>
													{resetLabel && (
														<div className="text-[11px] text-vscode-descriptionForeground truncate">
															{resetLabel}
														</div>
													)}
												</div>
												<div className="flex items-center gap-1.5 shrink-0 tabular-nums text-vscode-foreground">
													<span>{item.valueText}</span>
													{typeof item.remainingPercent === "number" && (
														<UsageRing percent={item.remainingPercent} />
													)}
												</div>
											</div>
										)
									})}
								</div>
							)}
						</div>
					)}

					<div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-vscode-dropdown-border p-2">
						<div className="flex flex-row gap-1">
							<IconButton
								iconClass="codicon-settings-gear"
								title={t("chat:modelSelector.settings")}
								onClick={openSettings}
							/>
						</div>
						<div className="flex items-center gap-1 pr-1">
							{showSearch && (
								<StandardTooltip content={t("chat:modelSelector.description")}>
									<span className="codicon codicon-info text-xs text-vscode-descriptionForeground opacity-70 hover:opacity-100 cursor-help" />
								</StandardTooltip>
							)}
							<h4 className="m-0 font-medium text-sm text-vscode-descriptionForeground">
								{t("chat:modelSelector.title")}
							</h4>
						</div>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}
