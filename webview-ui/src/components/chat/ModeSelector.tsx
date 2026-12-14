import React from "react"
import { Fzf } from "fzf"
import {
	Bug,
	Check,
	Code2,
	DraftingCompass,
	MessageCircleQuestion,
	Sparkles,
	Workflow,
	X,
	type LucideIcon,
} from "lucide-react"

import { type ModeConfig, type CustomModePrompts, TelemetryEventName } from "@roo-code/types"

import { type Mode, getAllModes, defaultModeSlug } from "@roo/modes"

import { vscode } from "@/utils/vscode"
import { telemetryClient } from "@/utils/TelemetryClient"
import { cn } from "@/lib/utils"
import { enabledSelectorTriggerClassName, selectorTriggerClassName } from "@/components/ui/selectorTriggerStyles"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { useRooPortal } from "@/components/ui/hooks/useRooPortal"
import { Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@/components/ui"

import { IconButton } from "./IconButton"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"

const SEARCH_THRESHOLD = 6

// Built-in modes ship emoji in their stored names. Use real icons instead and
// localize their labels; anything unknown (a user's own mode) keeps its name.
const BUILT_IN_MODE_ICONS: Record<string, LucideIcon> = {
	auto: Sparkles,
	architect: DraftingCompass,
	code: Code2,
	ask: MessageCircleQuestion,
	debug: Bug,
	orchestrator: Workflow,
}

// eslint-disable-next-line no-misleading-character-class
const EMOJI_PREFIX = /^\p{Extended_Pictographic}[\uFE0F\u200D\u20E3]*\s*/u

const stripLeadingEmoji = (value: string) => value.replace(EMOJI_PREFIX, "")

interface ModeSelectorProps {
	value: Mode
	onChange: (value: Mode) => void
	disabled?: boolean
	title: string
	triggerClassName?: string
	modeShortcutText: string
	customModes?: ModeConfig[]
	customModePrompts?: CustomModePrompts
	disableSearch?: boolean
	/** Skip the hover tooltip where the trigger already labels the control, e.g. the composer. */
	hideTooltip?: boolean
	/** Render only the mode icon (when available) to save horizontal space. */
	iconOnly?: boolean
	/** Optional classes for the popover menu surface (e.g. higher z-index when nested). */
	menuClassName?: string
}

export const ModeSelector = ({
	value,
	onChange,
	disabled = false,
	title,
	triggerClassName = "",
	modeShortcutText,
	customModes,
	customModePrompts,
	disableSearch = false,
	hideTooltip = false,
	iconOnly = false,
	menuClassName,
}: ModeSelectorProps) => {
	const [open, setOpen] = React.useState(false)
	const [searchValue, setSearchValue] = React.useState("")
	const searchInputRef = React.useRef<HTMLInputElement>(null)
	const selectedItemRef = React.useRef<HTMLDivElement>(null)
	const scrollContainerRef = React.useRef<HTMLDivElement>(null)
	const lastNotifiedInvalidModeRef = React.useRef<string | null>(null)
	const portalContainer = useRooPortal("roo-portal")
	const { hasOpenedModeSelector, setHasOpenedModeSelector } = useExtensionState()
	const { t } = useAppTranslation()

	const trackModeSelectorOpened = React.useCallback(() => {
		// Track telemetry every time the mode selector is opened.
		telemetryClient.capture(TelemetryEventName.MODE_SELECTOR_OPENED)

		// Track first-time usage for UI purposes.
		if (!hasOpenedModeSelector) {
			setHasOpenedModeSelector(true)
			vscode.postMessage({ type: "hasOpenedModeSelector", bool: true })
		}
	}, [hasOpenedModeSelector, setHasOpenedModeSelector])

	// Get all modes including custom modes and merge custom prompt descriptions.
	const modes = React.useMemo(() => {
		const allModes = getAllModes(customModes)

		return allModes.map((mode) => ({
			...mode,
			description: customModePrompts?.[mode.slug]?.description ?? mode.description,
		}))
	}, [customModes, customModePrompts])

	// Find the selected mode, falling back to default if current mode doesn't exist (e.g., after workspace switch)
	const selectedMode = React.useMemo(() => {
		return modes.find((mode) => mode.slug === value) ?? modes.find((mode) => mode.slug === defaultModeSlug)
	}, [modes, value])

	// Notify parent when current mode is invalid so it can update its state
	React.useEffect(() => {
		const isValidMode = modes.some((mode) => mode.slug === value)

		if (isValidMode) {
			lastNotifiedInvalidModeRef.current = null
			return
		}

		if (lastNotifiedInvalidModeRef.current === value) {
			return
		}

		const fallbackMode = modes.find((mode) => mode.slug === defaultModeSlug)
		if (fallbackMode) {
			lastNotifiedInvalidModeRef.current = value
			onChange(fallbackMode.slug as Mode)
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- onChange omitted to prevent loops when parent doesn't memoize
	}, [modes, value])

	// Build Fzf indices lazily only when searching.
	const nameSearchItems = React.useMemo(() => {
		if (!searchValue) return []
		return modes.map((mode) => ({
			original: mode,
			searchStr: [mode.name, mode.slug].filter(Boolean).join(" "),
		}))
	}, [searchValue, modes])

	const descriptionSearchItems = React.useMemo(() => {
		if (!searchValue) return []
		return modes.map((mode) => ({
			original: mode,
			searchStr: mode.description || "",
		}))
	}, [searchValue, modes])

	const nameFzfInstance = React.useMemo(
		() => (searchValue ? new Fzf(nameSearchItems, { selector: (item) => item.searchStr }) : null),
		[searchValue, nameSearchItems],
	)

	const descriptionFzfInstance = React.useMemo(
		() => (searchValue ? new Fzf(descriptionSearchItems, { selector: (item) => item.searchStr }) : null),
		[searchValue, descriptionSearchItems],
	)

	// Filter modes based on search value using fuzzy search with priority.
	const filteredModes = React.useMemo(() => {
		if (!searchValue || !nameFzfInstance || !descriptionFzfInstance) return modes

		// First search in names/slugs.
		const nameMatches = nameFzfInstance.find(searchValue)
		const nameMatchedModes = new Set(nameMatches.map((result) => result.item.original.slug))

		// Then search in descriptions.
		const descriptionMatches = descriptionFzfInstance.find(searchValue)

		// Combine results: name matches first, then description matches.
		const combinedResults = [
			...nameMatches.map((result) => result.item.original),
			...descriptionMatches
				.filter((result) => !nameMatchedModes.has(result.item.original.slug))
				.map((result) => result.item.original),
		]

		return combinedResults
	}, [modes, searchValue, nameFzfInstance, descriptionFzfInstance])

	const onClearSearch = React.useCallback(() => {
		setSearchValue("")
		searchInputRef.current?.focus()
	}, [])

	const handleSelect = React.useCallback(
		(modeSlug: string) => {
			onChange(modeSlug as Mode)
			setOpen(false)
			// Clear search after selection.
			setSearchValue("")
		},
		[onChange],
	)

	const onOpenChange = React.useCallback(
		(isOpen: boolean) => {
			if (isOpen) trackModeSelectorOpened()
			setOpen(isOpen)

			// Clear search when closing.
			if (!isOpen) {
				setSearchValue("")
			}
		},
		[trackModeSelectorOpened],
	)

	// Auto-focus search input and scroll to selected item when popover opens.
	React.useEffect(() => {
		if (open) {
			// Focus search input
			if (searchInputRef.current) {
				searchInputRef.current.focus()
			}

			requestAnimationFrame(() => {
				if (selectedItemRef.current && scrollContainerRef.current) {
					const container = scrollContainerRef.current
					const item = selectedItemRef.current

					// Calculate positions
					const containerHeight = container.clientHeight
					const itemTop = item.offsetTop
					const itemHeight = item.offsetHeight

					// Center the item in the container
					const scrollPosition = itemTop - containerHeight / 2 + itemHeight / 2

					// Ensure we don't scroll past boundaries
					const maxScroll = container.scrollHeight - containerHeight
					const finalScrollPosition = Math.min(Math.max(0, scrollPosition), maxScroll)

					container.scrollTo({
						top: finalScrollPosition,
						behavior: "instant",
					})
				}
			})
		}
	}, [open])

	const presentMode = React.useCallback(
		(mode: (typeof modes)[number] | undefined) => {
			if (!mode) return { icon: undefined, name: "", description: undefined }
			const builtIn = mode.slug in BUILT_IN_MODE_ICONS
			// Fall back to the stored label when a translation is absent (or stubbed in tests).
			const localize = (field: "name" | "description", fallback: string) => {
				const key = `chat:modeSelector.modes.${mode.slug}.${field}`
				const translated = t(key)
				return translated === key ? fallback : translated
			}
			return {
				// Custom modes get a neutral icon so every row is visually anchored.
				icon: BUILT_IN_MODE_ICONS[mode.slug] ?? Sparkles,
				name: builtIn ? localize("name", stripLeadingEmoji(mode.name)) : stripLeadingEmoji(mode.name),
				description: mode.description
					? builtIn
						? localize("description", mode.description)
						: mode.description
					: undefined,
			}
		},
		[t],
	)

	const selectedPresentation = presentMode(selectedMode)

	// Determine if search should be shown.
	const showSearch = !disableSearch && modes.length > SEARCH_THRESHOLD

	// Combine instruction text for tooltip.
	const instructionText = `${t("chat:modeSelector.description")} ${modeShortcutText}`

	return (
		<Popover open={open} onOpenChange={onOpenChange} data-testid="mode-selector-root">
			{(() => {
				const showIconOnly = iconOnly && Boolean(selectedPresentation.icon)
				const triggerLabel = selectedPresentation.name ? `${title}: ${selectedPresentation.name}` : title
				const trigger = (
					<PopoverTrigger
						disabled={disabled}
						data-testid="mode-selector-trigger"
						aria-label={showIconOnly ? triggerLabel : title}
						className={cn(
							"inline-flex items-center relative whitespace-nowrap px-1.5 py-1 text-xs",
							selectorTriggerClassName,
							disabled ? "opacity-50 cursor-not-allowed" : enabledSelectorTriggerClassName,
							triggerClassName,
							!disabled && !hasOpenedModeSelector
								? "bg-primary opacity-90 hover:bg-primary-hover text-vscode-button-foreground"
								: null,
						)}>
						{selectedPresentation.icon && (
							<selectedPresentation.icon
								aria-hidden="true"
								className={cn("size-3.5 shrink-0", !showIconOnly && "mr-1")}
							/>
						)}
						{!showIconOnly && <span className="truncate">{selectedPresentation.name}</span>}
					</PopoverTrigger>
				)
				return hideTooltip && !showIconOnly ? (
					trigger
				) : (
					<StandardTooltip
						open={open ? false : undefined}
						content={triggerLabel}
						className={chatTriggerTooltipClassName}>
						{trigger}
					</StandardTooltip>
				)
			})()}
			<PopoverContent
				data-testid="mode-selector-menu"
				align="start"
				sideOffset={4}
				container={portalContainer}
				onOpenAutoFocus={(e) => {
					if (!showSearch) e.preventDefault()
				}}
				onCloseAutoFocus={(e) => e.preventDefault()}
				className={cn(
					chatMenuBoundsClassName,
					chatMenuSurfaceClassName,
					"w-[min(20rem,calc(100vw-16px))] p-0 overflow-hidden",
					menuClassName,
				)}>
				<div className="flex flex-col w-full">
					{/* Show search bar only when there are more than SEARCH_THRESHOLD items, otherwise show info blurb */}
					{showSearch ? (
						<div className="relative p-2 border-b border-vscode-dropdown-border">
							<input
								ref={searchInputRef}
								value={searchValue}
								onChange={(e) => setSearchValue(e.target.value)}
								placeholder={t("chat:modeSelector.searchPlaceholder")}
								className="w-full h-8 px-2 py-1 text-xs bg-vscode-input-background text-vscode-input-foreground border border-vscode-input-border rounded focus:outline-0"
								data-testid="mode-search-input"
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
						<div className="p-3 border-b border-vscode-dropdown-border">
							<p className="m-0 text-xs text-vscode-descriptionForeground">{instructionText}</p>
						</div>
					)}

					{/* Mode List */}
					<div ref={scrollContainerRef} className="max-h-[300px] overflow-y-auto">
						{filteredModes.length === 0 && searchValue ? (
							<div className="py-2 px-3 text-sm text-vscode-foreground/70">
								{t("chat:modeSelector.noResults")}
							</div>
						) : (
							<div className="py-1">
								{filteredModes.map((mode) => {
									const isSelected = mode.slug === value
									const presentation = presentMode(mode)
									const ModeIcon = presentation.icon
									return (
										<div
											key={mode.slug}
											ref={isSelected ? selectedItemRef : null}
											onClick={() => handleSelect(mode.slug)}
											className={cn(
												"px-3 py-1.5 text-sm cursor-pointer flex items-center",
												"hover:bg-vscode-list-hoverBackground",
												isSelected
													? "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground"
													: "",
											)}
											data-testid="mode-selector-item">
											{ModeIcon && (
												<ModeIcon
													aria-hidden="true"
													className="mr-2 size-4 shrink-0 opacity-90"
												/>
											)}
											<div className="flex-1 min-w-0">
												<div className="font-bold truncate">{presentation.name}</div>
												{presentation.description && (
													<div className="text-xs text-vscode-descriptionForeground truncate">
														{presentation.description}
													</div>
												)}
											</div>
											{isSelected && <Check className="ml-auto size-4 p-0.5" />}
										</div>
									)
								})}
							</div>
						)}
					</div>

					{/* Bottom bar with buttons on left and title on right */}
					<div className="flex flex-row items-center justify-between px-2 py-2 border-t border-vscode-dropdown-border">
						<div className="flex flex-row gap-1">
							<IconButton
								iconClass="codicon-extensions"
								title={t("chat:modeSelector.marketplace")}
								onClick={() => {
									window.postMessage(
										{
											type: "action",
											action: "marketplaceButtonClicked",
											values: { marketplaceTab: "mode" },
										},
										"*",
									)
									setOpen(false)
								}}
							/>
							<IconButton
								iconClass="codicon-settings-gear"
								title={t("chat:modeSelector.settings")}
								onClick={() => {
									vscode.postMessage({
										type: "switchTab",
										tab: "settings",
										values: { section: "modes" },
									})
									setOpen(false)
								}}
							/>
						</div>

						{/* Info icon and title on the right - only show info icon when search bar is visible */}
						<div className="flex items-center gap-1 pr-1">
							{showSearch && (
								<StandardTooltip content={instructionText}>
									<span className="codicon codicon-info text-xs text-vscode-descriptionForeground opacity-70 hover:opacity-100 cursor-help" />
								</StandardTooltip>
							)}
							<h4 className="m-0 font-medium text-sm text-vscode-descriptionForeground">
								{t("chat:modeSelector.title")}
							</h4>
						</div>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}
