import { useState, useMemo, useCallback } from "react"
import { Fzf } from "fzf"
import { Layers } from "lucide-react"

import { cn } from "@/lib/utils"
import { enabledSelectorTriggerClassName, selectorTriggerClassName } from "@/components/ui/selectorTriggerStyles"
import { useRooPortal } from "@/components/ui/hooks/useRooPortal"
import { Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@/components/ui"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"
import { useAppTranslation } from "@/i18n/TranslationContext"
import { vscode } from "@/utils/vscode"
import { Button } from "@/components/ui"

import { IconButton } from "./IconButton"

interface ApiConfigSelectorProps {
	value: string
	displayName: string
	disabled?: boolean
	title: string
	onChange: (value: string) => void
	triggerClassName?: string
	/** Keep the profile name visible inside a portaled menu, where container queries do not apply. */
	alwaysShowName?: boolean
	/** Render only the profile icon to save horizontal space. */
	iconOnly?: boolean
	/** Optional classes for the popover menu surface (e.g. higher z-index when nested). */
	menuClassName?: string
	listApiConfigMeta: Array<{ id: string; name: string; modelId?: string }>
	pinnedApiConfigs?: Record<string, boolean>
	togglePinnedApiConfig: (id: string) => void
	lockApiConfigAcrossModes: boolean
	onToggleLockApiConfig: () => void
}

export const ApiConfigSelector = ({
	value,
	displayName,
	disabled = false,
	title,
	onChange,
	triggerClassName = "",
	alwaysShowName = false,
	iconOnly = false,
	menuClassName,
	listApiConfigMeta,
	pinnedApiConfigs,
	togglePinnedApiConfig,
	lockApiConfigAcrossModes,
	onToggleLockApiConfig,
}: ApiConfigSelectorProps) => {
	const { t } = useAppTranslation()
	const [open, setOpen] = useState(false)
	const [searchValue, setSearchValue] = useState("")
	const portalContainer = useRooPortal("roo-portal")

	// Build fuzzy search index lazily only when the user types a search query.
	const searchableItems = useMemo(
		() =>
			searchValue
				? listApiConfigMeta.map((config) => ({
						original: config,
						searchStr: config.name,
					}))
				: [],
		[searchValue, listApiConfigMeta],
	)

	const fzfInstance = useMemo(
		() => (searchValue ? new Fzf(searchableItems, { selector: (item) => item.searchStr }) : null),
		[searchValue, searchableItems],
	)

	// Filter configs based on search.
	const filteredConfigs = useMemo(() => {
		if (!searchValue || !fzfInstance) {
			return listApiConfigMeta
		}

		const matchingItems = fzfInstance.find(searchValue).map((result) => result.item.original)
		return matchingItems
	}, [listApiConfigMeta, searchValue, fzfInstance])

	// Separate pinned and unpinned configs.
	const { pinnedConfigs, unpinnedConfigs } = useMemo(() => {
		const pinned = filteredConfigs.filter((config) => pinnedApiConfigs?.[config.id])
		const unpinned = filteredConfigs.filter((config) => !pinnedApiConfigs?.[config.id])
		return { pinnedConfigs: pinned, unpinnedConfigs: unpinned }
	}, [filteredConfigs, pinnedApiConfigs])

	const handleSelect = useCallback(
		(configId: string) => {
			onChange(configId)
			setOpen(false)
			setSearchValue("")
		},
		[onChange],
	)

	const handleEditClick = useCallback(() => {
		vscode.postMessage({ type: "switchTab", tab: "settings" })
		setOpen(false)
	}, [])

	const renderConfigItem = useCallback(
		(config: { id: string; name: string; modelId?: string }, isPinned: boolean) => {
			const isCurrentConfig = config.id === value

			return (
				<div
					key={config.id}
					className={cn(
						"flex items-center gap-1 pr-3 text-sm group",
						"hover:bg-vscode-list-hoverBackground",
						isCurrentConfig &&
							"bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground",
					)}>
					<button
						type="button"
						aria-current={isCurrentConfig ? "true" : undefined}
						onClick={() => handleSelect(config.id)}
						className="flex min-w-0 flex-1 flex-col items-start gap-0.5 border-0 bg-transparent py-1.5 pl-3 text-left text-inherit cursor-pointer focus-visible:outline focus-visible:outline-vscode-focusBorder">
						<span className="min-w-0 [overflow-wrap:anywhere]">{config.name}</span>
						{config.modelId && (
							<span className="max-w-full wrap-anywhere text-xs text-vscode-descriptionForeground opacity-70">
								{config.modelId}
							</span>
						)}
					</button>
					<div className="flex items-center gap-1">
						{isCurrentConfig && (
							<div className="size-5 p-1 flex items-center justify-center">
								<span className="codicon codicon-check text-xs" />
							</div>
						)}
						<Button
							variant="ghost"
							size="icon"
							title={isPinned ? t("chat:unpin") : t("chat:pin")}
							aria-label={isPinned ? t("chat:unpin") : t("chat:pin")}
							onClick={() => {
								togglePinnedApiConfig(config.id)
								vscode.postMessage({ type: "toggleApiConfigPin", text: config.id })
							}}
							className={cn("size-5 flex items-center justify-center", {
								"opacity-0 group-hover:opacity-100 focus-visible:opacity-100":
									!isPinned && !isCurrentConfig,
								"bg-accent opacity-100": isPinned,
							})}>
							<span className="codicon codicon-pin text-xs opacity-50" />
						</Button>
					</div>
				</div>
			)
		},
		[value, handleSelect, t, togglePinnedApiConfig],
	)

	return (
		<Popover open={open} onOpenChange={setOpen} data-testid="api-config-selector-root">
			<StandardTooltip
				open={open ? false : undefined}
				content={displayName ? `${title}: ${displayName}` : title}
				className={chatTriggerTooltipClassName}>
				<PopoverTrigger
					disabled={disabled}
					data-testid="dropdown-trigger"
					aria-label={displayName ? `${title}: ${displayName}` : title}
					className={cn(
						"min-w-0 inline-flex items-center gap-1.5 relative px-1.5 py-1 text-xs",
						selectorTriggerClassName,
						disabled ? "opacity-50 cursor-not-allowed" : enabledSelectorTriggerClassName,
						triggerClassName,
					)}>
					<Layers className="size-3.5 shrink-0" />
					{(!iconOnly || alwaysShowName) && (
						<span
							className={cn(
								"min-w-0",
								alwaysShowName
									? "inline whitespace-normal wrap-anywhere"
									: "hidden truncate @min-[380px]/composer:inline",
							)}>
							{displayName}
						</span>
					)}
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				data-menu="profiles"
				align="start"
				side="top"
				sideOffset={4}
				collisionPadding={8}
				container={portalContainer}
				onOpenAutoFocus={(e) => {
					if (listApiConfigMeta.length <= 6) e.preventDefault()
				}}
				onCloseAutoFocus={(e) => e.preventDefault()}
				className={cn(
					chatMenuBoundsClassName,
					chatMenuSurfaceClassName,
					"flex w-[min(20rem,calc(100vw-16px))] flex-col p-0",
					menuClassName,
				)}>
				<div className="flex min-h-0 w-full flex-col">
					{/* Search input or info blurb */}
					{listApiConfigMeta.length > 6 ? (
						<div className="relative shrink-0 border-b border-vscode-dropdown-border p-2">
							<input
								aria-label={t("common:ui.search_placeholder")}
								value={searchValue}
								onChange={(e) => setSearchValue(e.target.value)}
								placeholder={t("common:ui.search_placeholder")}
								className="w-full h-8 px-2 py-1 text-xs bg-vscode-input-background text-vscode-input-foreground border border-vscode-input-border rounded focus:outline-0"
								autoFocus
							/>
							{searchValue.length > 0 && (
								<div className="absolute right-4 top-0 bottom-0 flex items-center justify-center">
									<span
										className="codicon codicon-close text-vscode-input-foreground opacity-50 hover:opacity-100 text-xs cursor-pointer"
										onClick={() => setSearchValue("")}
									/>
								</div>
							)}
						</div>
					) : (
						<div className="shrink-0 border-b border-vscode-dropdown-border p-3">
							<p className="text-xs text-vscode-descriptionForeground m-0">
								{t("prompts:apiConfiguration.select")}
							</p>
						</div>
					)}

					{/* Config list - single scroll container */}
					{filteredConfigs.length === 0 && searchValue ? (
						<div className="py-2 px-3 text-sm text-vscode-foreground/70">{t("common:ui.no_results")}</div>
					) : (
						<div className="max-h-[300px] min-h-12 overflow-y-auto">
							{/* Pinned configs - sticky header */}
							{pinnedConfigs.length > 0 && (
								<div
									className={cn(
										"sticky top-0 z-10 bg-popover py-1",
										unpinnedConfigs.length > 0 && "border-b border-vscode-dropdown-foreground/10",
									)}
									aria-label={t("prompts:apiConfiguration.pinnedGroupAriaLabel")}>
									{pinnedConfigs.map((config) => renderConfigItem(config, true))}
								</div>
							)}

							{/* Unpinned configs */}
							{unpinnedConfigs.length > 0 && (
								<div className="py-1" aria-label={t("prompts:apiConfiguration.allGroupAriaLabel")}>
									{unpinnedConfigs.map((config) => renderConfigItem(config, false))}
								</div>
							)}
						</div>
					)}

					{/* Bottom bar with buttons on left and title on right */}
					<div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-vscode-dropdown-border p-2">
						<div className="flex flex-row gap-1">
							<IconButton
								iconClass="codicon-settings-gear"
								title={t("chat:edit")}
								onClick={handleEditClick}
								tooltip={false}
							/>
							<IconButton
								iconClass={lockApiConfigAcrossModes ? "codicon-lock" : "codicon-unlock"}
								title={
									lockApiConfigAcrossModes
										? t("chat:unlockApiConfigAcrossModes")
										: t("chat:lockApiConfigAcrossModes")
								}
								className={lockApiConfigAcrossModes ? "text-vscode-focusBorder" : "opacity-60"}
								onClick={onToggleLockApiConfig}
							/>
						</div>

						{/* Info icon and title on the right with matching spacing */}
						<div className="flex items-center gap-1 pr-1">
							{listApiConfigMeta.length > 6 && (
								<StandardTooltip content={t("prompts:apiConfiguration.select")}>
									<span className="codicon codicon-info text-xs text-vscode-descriptionForeground opacity-70 hover:opacity-100 cursor-help" />
								</StandardTooltip>
							)}
							<h4 className="m-0 font-medium text-sm text-vscode-descriptionForeground">
								{t("prompts:apiConfiguration.title")}
							</h4>
						</div>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}
