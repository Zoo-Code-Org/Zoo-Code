import { useCallback, useMemo, useState } from "react"
import { Brain } from "lucide-react"
import { type ProviderSettings, type ReasoningEffortExtended, reasoningEfforts } from "@roo-code/types"

import { Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@/components/ui"
import { useRooPortal } from "@/components/ui/hooks/useRooPortal"
import { useSelectedModel } from "@/components/ui/hooks/useSelectedModel"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { cn } from "@/lib/utils"
import { vscode } from "@/utils/vscode"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"

export type ReasoningEffortOption = ReasoningEffortExtended | "disable"

const DEFAULT = "default" as const
type Selection = ReasoningEffortOption | typeof DEFAULT
const isOff = (value: Selection) => value === "disable" || value === "none"

/**
 * Levels worth offering for a model. A `true` flag means "the vendor pattern":
 * the standard ladder plus an explicit off switch unless the model requires one.
 */
export const getReasoningEffortOptions = (
	supports: boolean | ReasoningEffortOption[] | undefined,
	required: boolean | undefined,
): ReadonlyArray<ReasoningEffortOption> => {
	if (supports === true) {
		return required ? reasoningEfforts : ["disable", ...reasoningEfforts]
	}

	if (Array.isArray(supports)) {
		return required ? supports.filter((option) => !isOff(option)) : supports
	}

	return []
}

interface ReasoningEffortSelectorProps {
	apiConfiguration: ProviderSettings
	disabled?: boolean
	title: string
	triggerClassName?: string
	/** Force compact icon-only (true) or full text label (false); omit to follow container width. */
	compact?: boolean
	/** Optional classes for the popover menu surface (e.g. higher z-index when nested). */
	menuClassName?: string
}

export const ReasoningEffortSelector = ({
	apiConfiguration,
	disabled = false,
	title,
	triggerClassName = "",
	compact,
	menuClassName,
}: ReasoningEffortSelectorProps) => {
	const { t } = useAppTranslation()
	const portalContainer = useRooPortal("roo-portal")
	const { currentApiConfigName } = useExtensionState()
	const { info: modelInfo } = useSelectedModel(apiConfiguration)
	const [open, setOpen] = useState(false)

	const options = useMemo(
		() =>
			getReasoningEffortOptions(
				modelInfo?.supportsReasoningEffort as boolean | ReasoningEffortOption[] | undefined,
				modelInfo?.requiredReasoningEffort,
			),
		[modelInfo?.supportsReasoningEffort, modelInfo?.requiredReasoningEffort],
	)

	const stored = apiConfiguration?.reasoningEffort
	const storedOption = options.find((option) => option === stored)
	const current: Selection =
		(apiConfiguration.enableReasoningEffort === false ? options.find(isOff) : storedOption) ?? DEFAULT

	const provider = apiConfiguration?.apiProvider

	const handleSelect = useCallback(
		(value: Selection) => {
			setOpen(false)
			vscode.postMessage({
				type: "updateProfileModel",
				text: currentApiConfigName,
				values: {
					expectedProvider: provider,
					patch:
						value === DEFAULT
							? { reasoningEffort: null, enableReasoningEffort: null }
							: { reasoningEffort: value, enableReasoningEffort: value !== "disable" },
				},
			})
		},
		[currentApiConfigName, provider],
	)

	if (options.length === 0) {
		return null
	}

	const longLabel = (value: Selection) =>
		value === DEFAULT
			? t("chat:modelSelector.effortDefault")
			: isOff(value)
				? t("chat:modelSelector.effortLevels.none")
				: t(`chat:modelSelector.effortLevels.${value}`)

	const choices: Selection[] = [DEFAULT, ...options]

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<StandardTooltip
				open={open ? false : undefined}
				content={`${title}: ${longLabel(current)}`}
				className={chatTriggerTooltipClassName}>
				<PopoverTrigger
					disabled={disabled}
					data-testid="reasoning-effort-selector-trigger"
					aria-label={`${title}: ${longLabel(current)}`}
					className={cn(
						"flex items-center gap-0.5 whitespace-nowrap text-ellipsis overflow-hidden",
						"bg-transparent border-0 text-vscode-foreground",
						"transition-colors duration-150 focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder",
						disabled ? "opacity-50 cursor-not-allowed" : "opacity-80 hover:opacity-100 cursor-pointer",
						triggerClassName,
					)}>
					<Brain
						aria-hidden="true"
						className={cn(
							"size-3.5 shrink-0",
							compact === undefined ? "hidden @max-[520px]/composer:block" : compact ? "block" : "hidden",
						)}
					/>
					<span
						className={cn(
							"min-w-0 truncate",
							compact === undefined ? "@max-[520px]/composer:hidden" : compact ? "hidden" : "inline",
						)}>
						{longLabel(current)}
					</span>
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				data-testid="reasoning-effort-selector-menu"
				align="start"
				side="top"
				sideOffset={4}
				collisionPadding={8}
				container={portalContainer}
				onOpenAutoFocus={(e) => e.preventDefault()}
				onCloseAutoFocus={(e) => e.preventDefault()}
				className={cn(
					chatMenuBoundsClassName,
					chatMenuSurfaceClassName,
					"w-[min(12rem,calc(100vw-16px))] p-0",
					menuClassName,
				)}>
				<div className="px-3 py-2 text-xs font-medium border-b border-vscode-dropdown-border">
					{t("chat:modelSelector.effortTitle")}
				</div>
				<div role="listbox" className="flex flex-col p-1">
					{choices.map((option) => (
						<button
							key={option}
							role="option"
							aria-selected={current === option}
							data-testid={`reasoning-effort-option-${option}`}
							onClick={() => handleSelect(option)}
							className={cn(
								"flex items-center gap-2 px-2 py-1 text-xs rounded cursor-pointer text-left",
								"hover:bg-vscode-list-hoverBackground",
								current === option
									? "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground"
									: "",
							)}>
							<span className="w-3 shrink-0">{current === option ? "✓" : ""}</span>
							<span className="min-w-0 wrap-anywhere">{longLabel(option)}</span>
						</button>
					))}
				</div>
			</PopoverContent>
		</Popover>
	)
}
