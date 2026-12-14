import React from "react"
import { AlertTriangle, ListChecks, LayoutList, Settings, CheckCheck, Hand, X } from "lucide-react"

import { vscode } from "@/utils/vscode"

import { cn } from "@/lib/utils"
import { enabledSelectorTriggerClassName, selectorTriggerClassName } from "@/components/ui/selectorTriggerStyles"

import { useExtensionState } from "@/context/ExtensionStateContext"

import { useAppTranslation } from "@/i18n/TranslationContext"

import { useAutoApprovalToggles } from "@/hooks/useAutoApprovalToggles"
import { useAutoApprovalState } from "@/hooks/useAutoApprovalState"

import { useRooPortal } from "@/components/ui/hooks/useRooPortal"

import { Popover, PopoverContent, PopoverTrigger, StandardTooltip, ToggleSwitch, Button } from "@/components/ui"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"

import { AutoApproveSetting, autoApproveSettingsConfig } from "../settings/AutoApproveToggle"

interface AutoApproveDropdownProps {
	disabled?: boolean
	triggerClassName?: string
	/** Always use the icon + count form, for tight toolbars. */
	compact?: boolean
	composer?: boolean
}

export const AutoApproveDropdown = ({
	disabled = false,
	triggerClassName = "",
	compact = false,
	composer = false,
}: AutoApproveDropdownProps) => {
	const [open, setOpen] = React.useState(false)
	const portalContainer = useRooPortal("roo-portal")
	const { t } = useAppTranslation()

	const {
		autoApprovalEnabled,
		setAutoApprovalEnabled,
		cwd,
		alwaysAllowReadOnlyOutsideWorkspace,
		setAlwaysAllowReadOnlyOutsideWorkspace,
		alwaysAllowWriteOutsideWorkspace,
		setAlwaysAllowWriteOutsideWorkspace,
		alwaysAllowExecuteOutsideWorkspace,
		setAlwaysAllowExecuteOutsideWorkspace,
		alwaysAllowBrowserOutsideWorkspace,
		setAlwaysAllowBrowserOutsideWorkspace,
		setAlwaysAllowReadOnly,
		setAlwaysAllowWrite,
		setAlwaysAllowExecute,
		setAlwaysAllowMcp,
		setAlwaysAllowModeSwitch,
		setAlwaysAllowSubtasks,
		setAlwaysAllowFollowupQuestions,
		setAlwaysAllowBrowser,
		allowedCommands,
		setAllowedCommands,
		destructiveCommandGuardEnabled,
	} = useExtensionState()

	const toggles = useAutoApprovalToggles()

	const onAutoApproveToggle = React.useCallback(
		(key: AutoApproveSetting, value: boolean) => {
			vscode.postMessage({ type: "updateSettings", updatedSettings: { [key]: value } })

			switch (key) {
				case "alwaysAllowReadOnly":
					setAlwaysAllowReadOnly(value)
					break
				case "alwaysAllowWrite":
					setAlwaysAllowWrite(value)
					break
				case "alwaysAllowExecute":
					setAlwaysAllowExecute(value)
					break
				case "alwaysAllowMcp":
					setAlwaysAllowMcp(value)
					break
				case "alwaysAllowModeSwitch":
					setAlwaysAllowModeSwitch(value)
					break
				case "alwaysAllowSubtasks":
					setAlwaysAllowSubtasks(value)
					break
				case "alwaysAllowFollowupQuestions":
					setAlwaysAllowFollowupQuestions(value)
					break
				case "alwaysAllowBrowser":
					setAlwaysAllowBrowser(value)
					break
			}

			// If enabling any option, ensure autoApprovalEnabled is true.
			if (value && !autoApprovalEnabled) {
				setAutoApprovalEnabled(true)
				vscode.postMessage({ type: "autoApprovalEnabled", bool: true })
			}
		},
		[
			autoApprovalEnabled,
			setAlwaysAllowReadOnly,
			setAlwaysAllowWrite,
			setAlwaysAllowExecute,
			setAlwaysAllowMcp,
			setAlwaysAllowModeSwitch,
			setAlwaysAllowSubtasks,
			setAlwaysAllowFollowupQuestions,
			setAlwaysAllowBrowser,
			setAutoApprovalEnabled,
		],
	)

	const applyBulkAutoApprove = React.useCallback(
		(enabled: boolean) => {
			setAlwaysAllowReadOnly(enabled)
			setAlwaysAllowWrite(enabled)
			setAlwaysAllowExecute(enabled)
			setAlwaysAllowMcp(enabled)
			setAlwaysAllowModeSwitch(enabled)
			setAlwaysAllowSubtasks(enabled)
			setAlwaysAllowFollowupQuestions(enabled)
			setAlwaysAllowBrowser(enabled)

			const updatedSettings = Object.fromEntries(
				Object.keys(autoApproveSettingsConfig).map((key) => [key, enabled]),
			)
			vscode.postMessage({ type: "updateSettings", updatedSettings })

			if (enabled && !autoApprovalEnabled) {
				setAutoApprovalEnabled(true)
				vscode.postMessage({ type: "autoApprovalEnabled", bool: true })
			}
		},
		[
			autoApprovalEnabled,
			setAlwaysAllowReadOnly,
			setAlwaysAllowWrite,
			setAlwaysAllowExecute,
			setAlwaysAllowMcp,
			setAlwaysAllowModeSwitch,
			setAlwaysAllowSubtasks,
			setAlwaysAllowFollowupQuestions,
			setAlwaysAllowBrowser,
			setAutoApprovalEnabled,
		],
	)

	const handleSelectAll = React.useCallback(() => applyBulkAutoApprove(true), [applyBulkAutoApprove])
	const handleSelectNone = React.useCallback(() => applyBulkAutoApprove(false), [applyBulkAutoApprove])

	const allowAllCommands = (allowedCommands ?? []).includes("*")
	const handleToggleAllowAllCommands = React.useCallback(() => {
		const current = allowedCommands ?? []
		const nextAllowed = current.includes("*") ? current.filter((cmd) => cmd !== "*") : [...current, "*"]
		setAllowedCommands(nextAllowed)
		vscode.postMessage({ type: "updateSettings", updatedSettings: { allowedCommands: nextAllowed } })
	}, [allowedCommands, setAllowedCommands])

	const toggleOutsideWorkspace = React.useCallback(
		(next: boolean) => {
			setAlwaysAllowReadOnlyOutsideWorkspace?.(next)
			setAlwaysAllowWriteOutsideWorkspace?.(next)
			setAlwaysAllowExecuteOutsideWorkspace?.(next)
			setAlwaysAllowBrowserOutsideWorkspace?.(next)
			vscode.postMessage({
				type: "updateSettings",
				updatedSettings: {
					alwaysAllowReadOnlyOutsideWorkspace: next,
					alwaysAllowWriteOutsideWorkspace: next,
					alwaysAllowExecuteOutsideWorkspace: next,
					alwaysAllowBrowserOutsideWorkspace: next,
				},
			})
		},
		[
			setAlwaysAllowReadOnlyOutsideWorkspace,
			setAlwaysAllowWriteOutsideWorkspace,
			setAlwaysAllowExecuteOutsideWorkspace,
			setAlwaysAllowBrowserOutsideWorkspace,
		],
	)

	const hasAnyOutsideEnabled =
		(toggles.alwaysAllowReadOnly && Boolean(alwaysAllowReadOnlyOutsideWorkspace)) ||
		(toggles.alwaysAllowWrite && Boolean(alwaysAllowWriteOutsideWorkspace)) ||
		(toggles.alwaysAllowExecute && Boolean(alwaysAllowExecuteOutsideWorkspace)) ||
		(toggles.alwaysAllowBrowser && Boolean(alwaysAllowBrowserOutsideWorkspace))
	const hasOutsideSensitiveToggles =
		toggles.alwaysAllowReadOnly ||
		toggles.alwaysAllowWrite ||
		toggles.alwaysAllowExecute ||
		toggles.alwaysAllowBrowser

	const handleOpenSettings = React.useCallback(
		() =>
			window.postMessage({ type: "action", action: "settingsButtonClicked", values: { section: "autoApprove" } }),
		[],
	)

	// Handle the main auto-approval toggle
	const handleAutoApprovalToggle = React.useCallback(() => {
		const newValue = !(autoApprovalEnabled ?? false)
		setAutoApprovalEnabled(newValue)
		vscode.postMessage({ type: "autoApprovalEnabled", bool: newValue })
	}, [autoApprovalEnabled, setAutoApprovalEnabled])

	// Calculate enabled and total counts as separate properties
	const settingsArray = Object.values(autoApproveSettingsConfig)

	const enabledCount = React.useMemo(() => {
		return Object.values(toggles).filter((value) => !!value).length
	}, [toggles])

	const totalCount = React.useMemo(() => {
		return Object.keys(toggles).length
	}, [toggles])

	const { effectiveAutoApprovalEnabled } = useAutoApprovalState(toggles, autoApprovalEnabled)
	const triggerLabel = !effectiveAutoApprovalEnabled
		? t(composer ? "chat:autoApprove.askForApproval" : "chat:autoApprove.triggerLabelOff")
		: enabledCount === totalCount
			? t("chat:autoApprove.triggerLabelAll")
			: t("chat:autoApprove.triggerLabel", { count: enabledCount })
	const ManualApprovalIcon = composer ? Hand : X

	const tooltipText =
		!effectiveAutoApprovalEnabled || enabledCount === 0
			? t("chat:autoApprove.tooltipManage")
			: t("chat:autoApprove.tooltipStatus", {
					toggles: settingsArray
						.filter((setting) => toggles[setting.key])
						.map((setting) => t(setting.labelKey))
						.join(", "),
				})

	return (
		<Popover open={open} onOpenChange={setOpen} data-testid="auto-approve-dropdown-root">
			<StandardTooltip
				open={open ? false : undefined}
				content={tooltipText}
				className={chatTriggerTooltipClassName}>
				<PopoverTrigger
					disabled={disabled}
					data-testid="auto-approve-dropdown-trigger"
					aria-label={composer ? triggerLabel : undefined}
					className={cn(
						"inline-flex items-center gap-1.5 relative whitespace-nowrap px-1.5 py-1 text-xs",
						selectorTriggerClassName,
						!composer && "max-[300px]:shrink-0",
						disabled ? "opacity-50 cursor-not-allowed" : enabledSelectorTriggerClassName,
						triggerClassName,
					)}>
					{!effectiveAutoApprovalEnabled ? (
						<ManualApprovalIcon className="size-3.5 shrink-0" />
					) : (
						<CheckCheck className="size-3 flex-shrink-0" />
					)}

					<span
						className={cn(
							"min-w-0",
							composer
								? compact
									? "hidden"
									: "hidden truncate @min-[500px]/composer:inline"
								: compact
									? "hidden"
									: "hidden truncate min-[300px]:inline",
						)}>
						{triggerLabel}
					</span>
					{composer && (
						<span
							className={cn(
								"min-w-0 tabular-nums",
								compact ? "inline" : "hidden @max-[500px]/composer:inline",
							)}>
							{enabledCount}
						</span>
					)}
					{!composer && (
						<span className={compact ? "inline truncate min-w-0" : "inline min-[300px]:hidden min-w-0"}>
							{!effectiveAutoApprovalEnabled
								? t("chat:autoApprove.triggerLabelOffShort")
								: enabledCount === totalCount
									? t("chat:autoApprove.triggerLabelAll")
									: enabledCount}
						</span>
					)}
				</PopoverTrigger>
			</StandardTooltip>
			<PopoverContent
				data-testid="auto-approve-dropdown-menu"
				align="start"
				side={composer ? "top" : undefined}
				sideOffset={4}
				collisionPadding={8}
				container={portalContainer}
				className={cn(
					chatMenuBoundsClassName,
					chatMenuSurfaceClassName,
					"@container/approvals w-[min(22rem,calc(100vw-16px))] p-0",
				)}
				onOpenAutoFocus={(e) => e.preventDefault()}
				onCloseAutoFocus={(e) => e.preventDefault()}>
				<div className="flex flex-col w-full">
					<div className="px-3 py-2 border-b border-vscode-dropdown-border">
						<div className="flex items-center justify-between gap-2">
							<h4 className="m-0 font-medium text-xs text-vscode-foreground">
								{t("chat:autoApprove.title")}
							</h4>
							<button
								type="button"
								aria-label={t("chat:edit")}
								onClick={handleOpenSettings}
								className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-toolbar-hoverBackground hover:text-vscode-foreground cursor-pointer">
								<Settings className="size-3.5 shrink-0" />
							</button>
						</div>
						<p className="m-0 mt-0.5 text-[11px] leading-snug text-vscode-descriptionForeground">
							{t("chat:autoApprove.description")}
						</p>
					</div>
					<div className="grid grid-cols-1 @min-[300px]/approvals:grid-cols-2 gap-1 p-1.5">
						{settingsArray.map(({ key, labelKey, icon }) => {
							const isEnabled = toggles[key]
							return (
								<button
									key={key}
									type="button"
									onClick={() => onAutoApproveToggle(key, !isEnabled)}
									aria-pressed={isEnabled}
									disabled={!effectiveAutoApprovalEnabled}
									data-testid={`auto-approve-${key}`}
									className={cn(
										"flex min-w-0 items-center gap-2 rounded-md border-0 px-2 py-1.5 text-left text-xs transition-colors",
										!effectiveAutoApprovalEnabled
											? "opacity-50 cursor-not-allowed"
											: "cursor-pointer",
										isEnabled
											? "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground"
											: "bg-transparent text-vscode-foreground hover:bg-vscode-list-hoverBackground",
									)}>
									<span className={`codicon codicon-${icon} text-xs shrink-0 opacity-85`} />
									<span className="min-w-0 flex-1 truncate">{t(labelKey)}</span>
									<span className="w-3 shrink-0 text-right text-[11px]">{isEnabled ? "✓" : ""}</span>
								</button>
							)
						})}
					</div>

					{effectiveAutoApprovalEnabled && hasOutsideSensitiveToggles && (
						<div className="flex items-center justify-between gap-2 border-t border-vscode-dropdown-border/60 px-3 py-1.5 text-[11px] text-vscode-descriptionForeground">
							<span
								className={cn(
									"flex min-w-0 items-center gap-1 truncate",
									(hasAnyOutsideEnabled || !cwd) && "text-vscode-editorWarning-foreground",
								)}>
								{(hasAnyOutsideEnabled || !cwd) && <AlertTriangle className="size-3 shrink-0" />}
								<span className="min-w-0 truncate">
									{hasAnyOutsideEnabled
										? t("chat:autoApprove.outsideScopeRisky")
										: !cwd
											? t("chat:autoApprove.outsideScopeNoProject")
											: t("chat:autoApprove.outsideScopeAsk")}
								</span>
							</span>
							<StandardTooltip content={t("chat:autoApprove.outsideWorkspaceTooltip")}>
								<button
									type="button"
									onClick={() => toggleOutsideWorkspace(!hasAnyOutsideEnabled)}
									aria-pressed={hasAnyOutsideEnabled}
									data-testid="auto-approve-outside-workspace"
									className={cn(
										"shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors border cursor-pointer",
										hasAnyOutsideEnabled
											? "border-vscode-editorWarning-foreground/70 bg-vscode-editorWarning-foreground/15 text-vscode-editorWarning-foreground"
											: "border-vscode-dropdown-border bg-transparent text-vscode-foreground hover:bg-vscode-list-hoverBackground",
									)}>
									{hasAnyOutsideEnabled
										? t("chat:autoApprove.outsideWorkspaceAllowed")
										: t("chat:autoApprove.outsideWorkspaceAllow")}
								</button>
							</StandardTooltip>
						</div>
					)}

					{effectiveAutoApprovalEnabled && toggles.alwaysAllowExecute && (
						<div className="flex items-center justify-between gap-2 border-t border-vscode-dropdown-border/60 px-3 py-1.5 text-[11px] text-vscode-descriptionForeground">
							<span className="min-w-0 truncate">
								{destructiveCommandGuardEnabled
									? t("chat:autoApprove.executeScopeDcg")
									: allowAllCommands
										? t("chat:autoApprove.executeScopeAll")
										: t("chat:autoApprove.executeScopeList", {
												count: (allowedCommands ?? []).length,
											})}
							</span>
							{!destructiveCommandGuardEnabled && (
								<button
									type="button"
									onClick={handleToggleAllowAllCommands}
									aria-pressed={allowAllCommands}
									data-testid="auto-approve-execute-allow-all"
									className={cn(
										"shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors border",
										allowAllCommands
											? "border-vscode-focusBorder bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground cursor-pointer"
											: "border-vscode-dropdown-border bg-transparent text-vscode-foreground hover:bg-vscode-list-hoverBackground cursor-pointer",
									)}>
									{t("chat:autoApprove.allowAllCommands")}
								</button>
							)}
						</div>
					)}

					{/* Bottom bar with Select All/None buttons */}
					<div className="flex flex-wrap items-center justify-between gap-2 border-t border-vscode-dropdown-border px-2 py-1.5">
						<div className="flex flex-wrap gap-1">
							<Button
								variant="ghost"
								size="sm"
								aria-label={t("chat:autoApprove.selectAll")}
								onClick={handleSelectAll}
								disabled={!effectiveAutoApprovalEnabled}
								className={cn(
									"gap-1 px-2 py-1 text-xs font-medium h-auto",
									!effectiveAutoApprovalEnabled && "opacity-50 hover:opacity-50 cursor-not-allowed",
								)}>
								<ListChecks className="w-3.5 h-3.5" />
								<span>{t("chat:autoApprove.all")}</span>
							</Button>
							<Button
								variant="ghost"
								size="sm"
								aria-label={t("chat:autoApprove.selectNone")}
								onClick={handleSelectNone}
								disabled={!effectiveAutoApprovalEnabled}
								className={cn(
									"gap-1 px-2 py-1 text-xs font-medium h-auto",
									!effectiveAutoApprovalEnabled && "opacity-50 hover:opacity-50 cursor-not-allowed",
								)}>
								<LayoutList className="w-3.5 h-3.5" />
								<span>{t("chat:autoApprove.none")}</span>
							</Button>
						</div>

						<label
							className="flex items-center gap-2 pr-2 cursor-pointer"
							onClick={(e) => {
								// Prevent label click when clicking on the toggle switch itself
								if ((e.target as HTMLElement).closest('[role="switch"]')) {
									e.preventDefault()
									return
								}
								handleAutoApprovalToggle()
							}}>
							<ToggleSwitch
								checked={effectiveAutoApprovalEnabled}
								aria-label={t("chat:autoApprove.toggleAriaLabel")}
								onChange={handleAutoApprovalToggle}
							/>
							<span className={cn("text-sm font-bold select-none")}>{t("chat:autoApprove.enabled")}</span>
						</label>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	)
}
