import React, { useEffect, useMemo, useRef, useState } from "react"
import { getIconForFilePath, getIconUrlByName, getIconForDirectoryPath } from "vscode-material-icons"
import { Trans } from "react-i18next"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import { Settings } from "lucide-react"

import type { ModeConfig, Command } from "@roo-code/types"

import {
	ContextMenuOptionType,
	ContextMenuQueryItem,
	getContextMenuOptions,
	SearchResult,
} from "@src/utils/context-mentions"
import { removeLeadingNonAlphanumeric } from "@src/utils/removeLeadingNonAlphanumeric"
import { vscode } from "@src/utils/vscode"

import { buildDocLink } from "@/utils/docLinks"
import { cn } from "@/lib/utils"
import { chatMenuSurfaceClassName } from "./chatControlStyles"

interface ContextMenuProps {
	onSelect: (type: ContextMenuOptionType, value?: string) => void
	searchQuery: string
	inputValue: string
	onMouseDown: () => void
	selectedIndex: number
	setSelectedIndex: (index: number) => void
	selectedType: ContextMenuOptionType | null
	queryItems: ContextMenuQueryItem[]
	modes?: ModeConfig[]
	loading?: boolean
	dynamicSearchResults?: SearchResult[]
	commands?: Command[]
}

const ContextMenu: React.FC<ContextMenuProps> = ({
	onSelect,
	searchQuery,
	onMouseDown,
	selectedIndex,
	setSelectedIndex,
	selectedType,
	queryItems,
	modes,
	dynamicSearchResults = [],
	commands = [],
}) => {
	const [materialIconsBaseUri, setMaterialIconsBaseUri] = useState("")
	const { t } = useAppTranslation()
	const menuRef = useRef<HTMLDivElement>(null)

	const filteredOptions = useMemo(() => {
		return getContextMenuOptions(t, searchQuery, selectedType, queryItems, dynamicSearchResults, modes, commands)
	}, [t, searchQuery, selectedType, queryItems, dynamicSearchResults, modes, commands])

	useEffect(() => {
		if (menuRef.current) {
			const selectedElement = menuRef.current.children[selectedIndex] as HTMLElement
			if (selectedElement) {
				const menuRect = menuRef.current.getBoundingClientRect()
				const selectedRect = selectedElement.getBoundingClientRect()

				if (selectedRect.bottom > menuRect.bottom) {
					menuRef.current.scrollTop += selectedRect.bottom - menuRect.bottom
				} else if (selectedRect.top < menuRect.top) {
					menuRef.current.scrollTop -= menuRect.top - selectedRect.top
				}
			}
		}
	}, [selectedIndex])

	// get the icons base uri on mount
	useEffect(() => {
		const w = window as any
		setMaterialIconsBaseUri(w.MATERIAL_ICONS_BASE_URI)
	}, [])

	const renderOptionContent = (option: ContextMenuQueryItem) => {
		switch (option.type) {
			case ContextMenuOptionType.SectionHeader:
				return (
					<span
						style={{
							fontWeight: "bold",
							fontSize: "0.85em",
							color: "var(--vscode-descriptionForeground)",
						}}>
						{option.label}
					</span>
				)
			case ContextMenuOptionType.Mode:
				return (
					<div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
						<div style={{ lineHeight: "1.2" }}>
							<span>{option.slashCommand}</span>
						</div>
						{option.description && (
							<span
								style={{
									color: "var(--vscode-descriptionForeground)",
									fontSize: "0.9em",
									lineHeight: "1.2",
									whiteSpace: "nowrap",
									overflow: "hidden",
									textOverflow: "ellipsis",
								}}>
								{option.description}
							</span>
						)}
					</div>
				)
			case ContextMenuOptionType.Command:
				return (
					<div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
						<div style={{ lineHeight: "1.2", display: "flex", alignItems: "center", gap: "6px" }}>
							<span>{option.slashCommand}</span>
							{option.argumentHint && (
								<span
									style={{
										color: "var(--vscode-descriptionForeground)",
										fontSize: "0.9em",
										lineHeight: "1.2",
									}}>
									{option.argumentHint}
								</span>
							)}
						</div>
						{option.description && (
							<span
								style={{
									color: "var(--vscode-descriptionForeground)",
									fontSize: "0.9em",
									lineHeight: "1.2",
									whiteSpace: "nowrap",
									overflow: "hidden",
									textOverflow: "ellipsis",
								}}>
								{option.description}
							</span>
						)}
					</div>
				)
			case ContextMenuOptionType.Problems:
				return <span>{t("chat:contextMenu.problems")}</span>
			case ContextMenuOptionType.Terminal:
				return <span>{t("chat:contextMenu.terminal")}</span>
			case ContextMenuOptionType.URL:
				return <span>{t("chat:contextMenu.url")}</span>
			case ContextMenuOptionType.NoResults:
				return <span>{t("chat:contextMenu.noResults")}</span>
			case ContextMenuOptionType.Git:
				if (option.value) {
					return (
						<div style={{ display: "flex", flexDirection: "column", gap: 0 }}>
							<span style={{ lineHeight: "1.2" }}>{option.label}</span>
							<span
								style={{
									fontSize: "0.85em",
									color: "var(--vscode-descriptionForeground)",
									whiteSpace: "nowrap",
									overflow: "hidden",
									textOverflow: "ellipsis",
									lineHeight: "1.2",
								}}>
								{option.description}
							</span>
						</div>
					)
				} else {
					return <span>{t("chat:contextMenu.gitCommits")}</span>
				}
			case ContextMenuOptionType.File:
			case ContextMenuOptionType.OpenedFile:
			case ContextMenuOptionType.Folder:
				if (option.value) {
					// remove trailing slash
					const path = removeLeadingNonAlphanumeric(option.value || "").replace(/\/$/, "")
					const pathList = path.split("/")
					const filename = pathList.at(-1)
					const folderPath = pathList.slice(0, -1).join("/")
					return (
						<div
							style={{
								flex: 1,
								overflow: "hidden",
								display: "flex",
								gap: "0.5em",
								whiteSpace: "nowrap",
								alignItems: "center",
								justifyContent: "space-between",
								textAlign: "left",
							}}>
							<span>{filename}</span>
							<span
								style={{
									whiteSpace: "nowrap",
									overflow: "hidden",
									textOverflow: "ellipsis",
									direction: "rtl",
									textAlign: "right",
									flex: 1,
									color: "var(--vscode-descriptionForeground)",
									fontSize: "0.75em",
								}}>
								{folderPath}
							</span>
						</div>
					)
				} else {
					return (
						<span>
							{option.type === ContextMenuOptionType.File
								? t("chat:contextMenu.addFile")
								: t("chat:contextMenu.addFolder")}
						</span>
					)
				}
		}
	}

	const getIconForOption = (option: ContextMenuQueryItem): string => {
		switch (option.type) {
			case ContextMenuOptionType.Mode:
				return "symbol-misc"
			case ContextMenuOptionType.Command:
				return "play"
			case ContextMenuOptionType.OpenedFile:
				return "window"
			case ContextMenuOptionType.File:
				return "file"
			case ContextMenuOptionType.Folder:
				return "folder"
			case ContextMenuOptionType.Problems:
				return "warning"
			case ContextMenuOptionType.Terminal:
				return "terminal"
			case ContextMenuOptionType.URL:
				return "link"
			case ContextMenuOptionType.Git:
				return "git-commit"
			case ContextMenuOptionType.NoResults:
				return "info"
			default:
				return "file"
		}
	}

	const getMaterialIconForOption = (option: ContextMenuQueryItem): string => {
		// only take the last part of the path to handle both file and folder icons
		// since material-icons have specific folder icons, we use them if available
		const name = option.value?.split("/").filter(Boolean).at(-1) ?? ""
		const iconName =
			option.type === ContextMenuOptionType.Folder ? getIconForDirectoryPath(name) : getIconForFilePath(name)
		return getIconUrlByName(iconName, materialIconsBaseUri)
	}

	const isOptionSelectable = (option: ContextMenuQueryItem): boolean => {
		return (
			option.type !== ContextMenuOptionType.NoResults &&
			option.type !== ContextMenuOptionType.URL &&
			option.type !== ContextMenuOptionType.SectionHeader
		)
	}

	const handleSettingsClick = (e: React.MouseEvent) => {
		// Prevent any default behavior
		e.preventDefault()
		// Switch to settings tab and navigate to slash commands section
		vscode.postMessage({
			type: "switchTab",
			tab: "settings",
			values: { section: "slashCommands" },
		})
	}

	return (
		<div
			className="absolute bottom-[calc(100%-6px)] left-3 right-3 overflow-visible z-[1000]"
			onMouseDown={onMouseDown}>
			<div
				className={cn(
					chatMenuSurfaceClassName,
					"bg-popover text-popover-foreground border flex flex-col max-h-[300px] overflow-hidden",
				)}>
				{/* Settings button for slash commands */}
				{searchQuery === "/" && (
					<div className="px-3 py-2.5 border-b border-vscode-dropdown-border flex items-start gap-3 justify-between shrink-0">
						{searchQuery.length === 1 && (
							<div className="text-sm min-w-0">
								<p className="font-semibold text-sm text-vscode-foreground m-0 mb-0.5">
									{t("settings:sections.slashCommands")}
								</p>
								<p className="text-xs text-vscode-descriptionForeground m-0 leading-snug">
									<Trans
										t={t}
										i18nKey="settings:slashCommands.description"
										components={{
											DocsLink: (
												<a
													href={buildDocLink(
														"features/slash-commands",
														"slash_commands_settings",
													)}
													target="_blank"
													rel="noopener noreferrer"
													className="text-vscode-textLink-foreground hover:underline">
													{t("common:docsLink.label")}
												</a>
											),
										}}
									/>
								</p>
							</div>
						)}
						<button
							type="button"
							className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-toolbar-hoverBackground hover:text-vscode-foreground cursor-pointer transition-colors"
							onClick={handleSettingsClick}
							onMouseDown={(e) => {
								e.stopPropagation()
								e.preventDefault()
							}}
							title={t("chat:slashCommands.manageCommands")}>
							<Settings size={15} />
						</button>
					</div>
				)}
				<div
					ref={menuRef}
					className="scrollable flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain p-1.5 flex flex-col gap-0.5">
					{filteredOptions && filteredOptions.length > 0 ? (
						filteredOptions.map((option, index) => {
							const isSelected = index === selectedIndex && isOptionSelectable(option)
							const isSectionHeader = option.type === ContextMenuOptionType.SectionHeader
							return (
								<div
									key={`${option.type}-${option.value || index}`}
									onClick={() => isOptionSelectable(option) && onSelect(option.type, option.value)}
									className={cn(
										"relative flex items-center justify-between transition-colors",
										isSectionHeader
											? "px-2 pt-2.5 pb-1 mb-0.5 border-b border-vscode-dropdown-border/70 cursor-default"
											: "rounded-md px-2.5 py-1.5",
										!isSectionHeader &&
											(isOptionSelectable(option) ? "cursor-pointer" : "cursor-default"),
										isSelected
											? "bg-vscode-list-activeSelectionBackground text-vscode-list-activeSelectionForeground"
											: "text-vscode-dropdown-foreground",
									)}
									onMouseEnter={() => isOptionSelectable(option) && setSelectedIndex(index)}>
									<div className="flex items-center flex-1 min-w-0 overflow-hidden relative">
										{(option.type === ContextMenuOptionType.File ||
											option.type === ContextMenuOptionType.Folder ||
											option.type === ContextMenuOptionType.OpenedFile) && (
											<img
												src={getMaterialIconForOption(option)}
												alt=""
												className="mr-2 shrink-0 w-4 h-4"
											/>
										)}
										{option.type !== ContextMenuOptionType.Mode &&
											option.type !== ContextMenuOptionType.Command &&
											option.type !== ContextMenuOptionType.File &&
											option.type !== ContextMenuOptionType.Folder &&
											option.type !== ContextMenuOptionType.OpenedFile &&
											option.type !== ContextMenuOptionType.SectionHeader &&
											getIconForOption(option) && (
												<i
													className={`codicon codicon-${getIconForOption(option)} mr-2 shrink-0 text-[14px] opacity-85`}
												/>
											)}
										{renderOptionContent(option)}
									</div>
									{(option.type === ContextMenuOptionType.File ||
										option.type === ContextMenuOptionType.Folder ||
										option.type === ContextMenuOptionType.Git) &&
										!option.value && (
											<i className="codicon codicon-chevron-right text-[10px] shrink-0 ml-2 opacity-70" />
										)}
								</div>
							)
						})
					) : (
						<div className="px-2.5 py-2 flex items-center justify-center text-xs text-vscode-descriptionForeground">
							<span>{t("chat:contextMenu.noResults")}</span>
						</div>
					)}
				</div>
			</div>
		</div>
	)
}

export default ContextMenu
