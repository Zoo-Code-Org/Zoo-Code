import React, { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useEvent } from "react-use"
import DynamicTextArea from "react-textarea-autosize"
import {
	Plus,
	Ellipsis,
	Paperclip,
	Folder,
	AtSign,
	SquarePen,
	Globe,
	VolumeX,
	X,
	ListEnd,
	Square,
	ArrowRight,
	LogIn,
	LogOut,
	SquareArrowOutUpRight,
	Sparkles,
	Loader2,
	Shield,
} from "lucide-react"

import { DEFAULT_TERMINAL_SANDBOX_ENABLED, type ExtensionMessage, type MentionSegment } from "@roo-code/types"
import { generatedSegments } from "@roo/mentionSegments"
import { getZooCodeAuthUrl } from "@src/oauth/urls"

import { mentionRegex, mentionRegexGlobal, commandRegexGlobal, unescapeSpaces } from "@roo/context-mentions"
import { WebviewMessage } from "@roo/WebviewMessage"
import { Mode, getAllModes } from "@roo/modes"

import { vscode } from "@src/utils/vscode"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { useAppTranslation } from "@src/i18n/TranslationContext"
import {
	ContextMenuOptionType,
	getContextMenuOptions,
	insertMention,
	removeMention,
	shouldShowContextMenu,
	SearchResult,
} from "@src/utils/context-mentions"
import { cn } from "@src/lib/utils"
import { convertToMentionPath } from "@src/utils/path-mentions"
import { Popover, PopoverContent, PopoverTrigger, StandardTooltip } from "@src/components/ui"
import { useRooPortal } from "@src/components/ui/hooks/useRooPortal"
import { useSelectedModel } from "@src/components/ui/hooks/useSelectedModel"

import Thumbnails from "../common/Thumbnails"
import { ModeSelector } from "./ModeSelector"
import { ApiConfigSelector } from "./ApiConfigSelector"
import { ModelSelector } from "./ModelSelector"
import {
	ReasoningEffortSelector,
	getReasoningEffortOptions,
	type ReasoningEffortOption,
} from "./ReasoningEffortSelector"
import { chatMenuBoundsClassName, chatMenuSurfaceClassName, chatTriggerTooltipClassName } from "./chatControlStyles"
import { AutoApproveDropdown } from "./AutoApproveDropdown"
import { MAX_IMAGES_PER_MESSAGE } from "./constants"
import ContextMenu from "./ContextMenu"
import { IndexingStatusBadge } from "./IndexingStatusBadge"
import { usePromptHistory } from "./hooks/usePromptHistory"

const COMPOSER_TEXT = "px-3 pb-2 font-vscode-font-family text-base leading-vscode-editor-line-height"
const COMPOSER_TRIGGER = "min-h-7 min-w-0 rounded-md border-0 bg-transparent px-1.5 text-xs"
const COMPOSER_ICON_BUTTON =
	"inline-flex size-7 shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-toolbar-hoverBackground hover:text-vscode-foreground cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder"
const COMPOSER_MENU_BUTTON =
	"flex min-h-8 w-full items-center gap-3 rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-base text-vscode-foreground enabled:cursor-pointer enabled:hover:bg-vscode-toolbar-hoverBackground focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder disabled:opacity-50"
const COMPOSER_MENU_ICON = "size-4 shrink-0 text-vscode-descriptionForeground"

// Data transfer types that signal a file-oriented drag rather than an in-webview
// text selection drag. "Files" covers drags from the OS file manager; the
// remaining types are set by VS Code when dragging resources from the Explorer
// or editor tabs, in local and remote workspaces alike (see fillEditorsDragData
// in VS Code's workbench drag-and-drop code). Bare text/uri-list also
// identifies browser link drags, so it must retain native drop behavior.
const FILE_DRAG_DATA_TRANSFER_TYPES = [
	"Files",
	"ResourceURLs",
	"CodeEditors",
	"CodeFiles",
	"application/vnd.code.uri-list",
]

// Chromium lowercases custom drag types; compare without relying on casing.
const isFileDrag = (dataTransfer: DataTransfer): boolean =>
	dataTransfer.types.some((type) =>
		FILE_DRAG_DATA_TRANSFER_TYPES.some((fileType) => fileType.toLowerCase() === type.toLowerCase()),
	)

interface ComposerToolbarLayout {
	showMode: boolean
	showProfile: boolean
	showReasoning: boolean
	compactMode: boolean
	compactProfile: boolean
	compactReasoning: boolean
	compactAutoApprove: boolean
	compactModel: boolean
}

const FULL_TOOLBAR_LAYOUT: ComposerToolbarLayout = {
	showMode: true,
	showProfile: true,
	showReasoning: true,
	compactMode: false,
	compactProfile: false,
	compactReasoning: false,
	compactAutoApprove: false,
	compactModel: false,
}

/**
 * Keeps the active model name untruncated by collapsing secondary toolbar
 * controls to icons first, and moving them into the "+" menu only when even
 * icon buttons would crowd out the model label.
 */
function computeComposerToolbarLayout({
	composerWidth,
	modelLabel,
	profileLabelLength,
	hasMode,
	hasReasoning,
	isEditMode,
	hasEnqueue,
}: {
	composerWidth: number | null
	modelLabel: string
	profileLabelLength: number
	hasMode: boolean
	hasReasoning: boolean
	isEditMode: boolean
	hasEnqueue: boolean
}): ComposerToolbarLayout {
	if (composerWidth === null || composerWidth <= 0) {
		return FULL_TOOLBAR_LAYOUT
	}

	const modelReserve = Math.min(200, Math.max(90, Math.ceil(modelLabel.length * 6.3) + 32))
	const horizontalPadding = composerWidth >= 480 ? 32 : 16
	const gapWidth = composerWidth >= 480 ? 18 : 12
	const extraActionButtons = (isEditMode ? 32 : 0) + (hasEnqueue ? 32 : 0)
	const chromeWidth = horizontalPadding + 56 + gapWidth + extraActionButtons + 38
	const fixedBaseWidth = chromeWidth + modelReserve

	const ICON_SLOT = composerWidth >= 480 ? 32 : 30
	const totalIconsNeeded = ((hasMode ? 1 : 0) + (hasReasoning ? 1 : 0) + 1) * ICON_SLOT
	let remaining = composerWidth - fixedBaseWidth
	const hasOverflow = remaining < totalIconsNeeded
	if (hasOverflow) {
		// Reserve space for the "..." overflow button when at least one control moves into it.
		remaining -= ICON_SLOT
	}

	const modelAvailableWidth = composerWidth - chromeWidth - (hasOverflow ? ICON_SLOT : 0)
	const modelLabelWidth = Math.max(90, Math.ceil(modelLabel.length * 7.6) + 56)
	const compactModel = modelAvailableWidth < modelLabelWidth

	let showMode = false
	if (hasMode && remaining >= ICON_SLOT) {
		showMode = true
		remaining -= ICON_SLOT
	}

	let showReasoning = false
	if (hasReasoning && remaining >= ICON_SLOT) {
		showReasoning = true
		remaining -= ICON_SLOT
	}

	let showProfile = false
	if (remaining >= ICON_SLOT) {
		showProfile = true
		remaining -= ICON_SLOT
	}

	let compactMode = true
	if (showMode && remaining >= 58) {
		compactMode = false
		remaining -= 58
	}

	const profileExtra = Math.min(84, Math.max(36, profileLabelLength * 7 + 8))
	let compactProfile = true
	if (showProfile && remaining >= profileExtra) {
		compactProfile = false
		remaining -= profileExtra
	}

	let compactReasoning = true
	if (showReasoning && remaining >= 86) {
		compactReasoning = false
		remaining -= 86
	}

	const compactAutoApprove = remaining < 118

	return {
		showMode,
		showProfile,
		showReasoning,
		compactMode,
		compactProfile,
		compactReasoning,
		compactAutoApprove,
		compactModel,
	}
}

interface ChatTextAreaProps {
	inputValue: string
	setInputValue: (value: string) => void
	/** Programmatic updates preserve the chat box authorization scope. */
	/** Sets generated text, such as an enhanced prompt. Falls back to `setInputValue`. */
	setInputValueGenerated?: (value: string) => void
	/** Reads the draft's segments. Null means all user text. */
	getInputSegments?: () => MentionSegment[] | null
	/** Sets the value with its segments, for prompt history. */
	setInputValueWithSegments?: (value: string, segments: MentionSegment[] | null) => void
	sendingDisabled: boolean
	selectApiConfigDisabled: boolean
	placeholderText: string
	selectedImages: string[]
	setSelectedImages: React.Dispatch<React.SetStateAction<string[]>>
	onSend: () => void
	onAcceptPrimaryAction?: () => void
	onSelectImages: () => void
	onSelectFiles?: () => void
	shouldDisableImages: boolean
	onHeightChange?: (height: number) => void
	setMode?: (value: Mode) => void
	mode?: Mode
	modeShortcutText?: string
	// Edit mode props
	isEditMode?: boolean
	onCancel?: () => void
	// Stop/Queue functionality
	isStreaming?: boolean
	onStop?: () => void
	onEnqueueMessage?: () => void
}

export const ChatTextArea = forwardRef<HTMLTextAreaElement, ChatTextAreaProps>(
	(
		{
			inputValue,
			setInputValue,
			setInputValueGenerated,
			getInputSegments,
			setInputValueWithSegments,
			selectApiConfigDisabled,
			placeholderText,
			selectedImages,
			setSelectedImages,
			onSend,
			onAcceptPrimaryAction,
			onSelectImages,
			onSelectFiles,
			shouldDisableImages,
			onHeightChange,
			setMode,
			mode,
			modeShortcutText,
			isEditMode = false,
			onCancel,
			isStreaming = false,
			onStop,
			onEnqueueMessage,
		},
		ref,
	) => {
		// A malformed follow-up answer can push a non-string value into the input state
		// (issue #1226). Normalize once so every string operation below (trim, slice,
		// indexing, paste, drop, and the textarea value) is safe.
		const normalizedInputValue = typeof inputValue === "string" ? inputValue : ""

		const { t } = useAppTranslation()
		const {
			filePaths,
			openedTabs,
			apiConfiguration,
			currentApiConfigName,
			listApiConfigMeta,
			customModes,
			customModePrompts,
			cwd,
			pinnedApiConfigs,
			togglePinnedApiConfig,
			taskHistory,
			clineMessages,
			commands,
			enterBehavior,
			lockApiConfigAcrossModes,
			browserToolEnabled,
			setBrowserToolEnabled,
			terminalSandboxEnabled,
			setTerminalSandboxEnabled,
			zooCodeIsAuthenticated,
			zooCodeBaseUrl,
			uriScheme,
			deviceName,
		} = useExtensionState()

		const zooCodeAuthUrl = getZooCodeAuthUrl(uriScheme, zooCodeBaseUrl, deviceName)

		// Find the ID and display text for the currently selected API configuration.
		const { currentConfigId, displayName } = useMemo(() => {
			const currentConfig = listApiConfigMeta?.find((config) => config.name === currentApiConfigName)
			return {
				currentConfigId: currentConfig?.id || "",
				displayName: currentApiConfigName || "", // Use the name directly for display.
			}
		}, [listApiConfigMeta, currentApiConfigName])

		const [gitCommits, setGitCommits] = useState<any[]>([])
		const [showDropdown, setShowDropdown] = useState(false)
		const [fileSearchResults, setFileSearchResults] = useState<SearchResult[]>([])
		const [searchLoading, setSearchLoading] = useState(false)
		const [searchRequestId, setSearchRequestId] = useState<string>("")

		// Close dropdown when clicking outside.
		useEffect(() => {
			const handleClickOutside = () => {
				if (showDropdown) {
					setShowDropdown(false)
				}
			}

			document.addEventListener("mousedown", handleClickOutside)
			return () => document.removeEventListener("mousedown", handleClickOutside)
		}, [showDropdown])

		// Generated text routes through this setter so it is never marked as user text.
		const setInputValueProgrammatic = setInputValueGenerated ?? setInputValue
		const [isEnhancingPrompt, setIsEnhancingPrompt] = useState(false)

		const programmaticInsertRef = useRef(false)

		// Handle enhanced prompt response and search results.
		useEffect(() => {
			const messageHandler = (event: MessageEvent) => {
				const message = event.data

				if (message.type === "enhancedPrompt") {
					if (message.text && textAreaRef.current) {
						try {
							// Use execCommand to replace text while preserving undo history
							if (document.execCommand) {
								// Use native browser methods to preserve undo stack
								const textarea = textAreaRef.current

								// Focus the textarea to ensure it's the active element
								textarea.focus()

								// Select all text first
								textarea.select()
								programmaticInsertRef.current = true
								if (!document.execCommand("insertText", false, message.text)) {
									// No input event follows, so the flag would tag the next keystroke generated.
									programmaticInsertRef.current = false
									setInputValueProgrammatic(message.text)
								}
							} else {
								setInputValueProgrammatic(message.text)
							}
						} catch {
							programmaticInsertRef.current = false
							setInputValueProgrammatic(message.text)
						}
					}
					setIsEnhancingPrompt(false)
				} else if (message.type === "insertTextIntoTextarea") {
					if (message.text && textAreaRef.current) {
						// Insert the command text at the current cursor position
						const textarea = textAreaRef.current
						const currentValue = normalizedInputValue
						const cursorPos = textarea.selectionStart || 0

						// Check if we need to add a space before the command
						const textBefore = currentValue.slice(0, cursorPos)
						const needsSpaceBefore = textBefore.length > 0 && !textBefore.endsWith(" ")
						const prefix = needsSpaceBefore ? " " : ""

						// Insert the text at cursor position
						const newValue =
							currentValue.slice(0, cursorPos) +
							prefix +
							message.text +
							" " +
							currentValue.slice(cursorPos)
						// The user chose this text, so it is a normal edit.
						setInputValue(newValue)

						// Set cursor position after the inserted text
						const newCursorPos = cursorPos + prefix.length + message.text.length + 1
						setTimeout(() => {
							if (textAreaRef.current) {
								textAreaRef.current.focus()
								textAreaRef.current.setSelectionRange(newCursorPos, newCursorPos)
							}
						}, 0)
					}
				} else if (message.type === "commitSearchResults") {
					const commits = message.commits.map((commit: any) => ({
						type: ContextMenuOptionType.Git,
						value: commit.hash,
						label: commit.subject,
						description: `${commit.shortHash} by ${commit.author} on ${commit.date}`,
						icon: "$(git-commit)",
					}))

					setGitCommits(commits)
				} else if (message.type === "fileSearchResults") {
					setSearchLoading(false)
					if (message.requestId === searchRequestId) {
						setFileSearchResults(message.results || [])
					}
				}
			}

			window.addEventListener("message", messageHandler)
			return () => window.removeEventListener("message", messageHandler)
		}, [setInputValue, setInputValueProgrammatic, searchRequestId, normalizedInputValue])

		const [isDraggingOver, setIsDraggingOver] = useState(false)
		const [showContextMenu, setShowContextMenu] = useState(false)
		const [composerMenuOpen, setComposerMenuOpen] = useState(false)
		const [cursorPosition, setCursorPosition] = useState(0)
		const [searchQuery, setSearchQuery] = useState("")
		const textAreaRef = useRef<HTMLTextAreaElement | null>(null)
		const [isMouseDownOnMenu, setIsMouseDownOnMenu] = useState(false)
		const highlightLayerRef = useRef<HTMLDivElement>(null)
		const [selectedMenuIndex, setSelectedMenuIndex] = useState(-1)
		const [selectedType, setSelectedType] = useState<ContextMenuOptionType | null>(null)
		const [justDeletedSpaceAfterMention, setJustDeletedSpaceAfterMention] = useState(false)
		const [intendedCursorPosition, setIntendedCursorPosition] = useState<number | null>(null)
		const contextMenuContainerRef = useRef<HTMLDivElement>(null)

		// Use custom hook for prompt history navigation
		const { handleHistoryNavigation, resetHistoryNavigation, resetOnInputChange } = usePromptHistory({
			clineMessages,
			taskHistory,
			cwd,
			inputValue: normalizedInputValue,
			setInputValue,
			getSegments: getInputSegments,
			setInputValueWithSegments,
		})

		// Fetch git commits when Git is selected or when typing a hash.
		useEffect(() => {
			if (selectedType === ContextMenuOptionType.Git || /^[a-f0-9]+$/i.test(searchQuery)) {
				const message: WebviewMessage = {
					type: "searchCommits",
					query: searchQuery || "",
				} as const
				vscode.postMessage(message)
			}
		}, [selectedType, searchQuery])

		const handleEnhancePrompt = useCallback(() => {
			setComposerMenuOpen(false)
			const trimmedInput = normalizedInputValue.trim()
			if (trimmedInput) {
				setIsEnhancingPrompt(true)
				vscode.postMessage({ type: "enhancePrompt" as const, text: trimmedInput })
			} else {
				setInputValueProgrammatic(t("chat:enhancePromptDescription"))
			}
		}, [normalizedInputValue, setInputValueProgrammatic, t])

		const allModes = useMemo(() => getAllModes(customModes), [customModes])

		// Memoized check for whether the input has content (text or images)
		const hasInputContent = useMemo(() => {
			return normalizedInputValue.trim().length > 0 || selectedImages.length > 0
		}, [normalizedInputValue, selectedImages])

		// Compute the key combination text for the send button tooltip based on enterBehavior
		const sendKeyCombination = useMemo(() => {
			if (enterBehavior === "newline") {
				// When Enter = newline, Ctrl/Cmd+Enter sends
				const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0
				return isMac ? "⌘+Enter" : "Ctrl+Enter"
			}
			// Default: Enter sends
			return "Enter"
		}, [enterBehavior])

		const queryItems = useMemo(() => {
			return [
				{ type: ContextMenuOptionType.Problems, value: "problems" },
				{ type: ContextMenuOptionType.Terminal, value: "terminal" },
				...gitCommits,
				...openedTabs
					.filter((tab) => tab.path)
					.map((tab) => ({
						type: ContextMenuOptionType.OpenedFile,
						value: "/" + tab.path,
					})),
				...filePaths
					.map((file) => "/" + file)
					.filter((path) => !openedTabs.some((tab) => tab.path && "/" + tab.path === path)) // Filter out paths that are already in openedTabs
					.map((path) => ({
						type: path.endsWith("/") ? ContextMenuOptionType.Folder : ContextMenuOptionType.File,
						value: path,
					})),
			]
		}, [filePaths, gitCommits, openedTabs])

		useEffect(() => {
			const handleClickOutside = (event: MouseEvent) => {
				if (
					contextMenuContainerRef.current &&
					!contextMenuContainerRef.current.contains(event.target as Node)
				) {
					setShowContextMenu(false)
				}
			}

			if (showContextMenu) {
				document.addEventListener("mousedown", handleClickOutside)
			}

			return () => {
				document.removeEventListener("mousedown", handleClickOutside)
			}
		}, [showContextMenu, setShowContextMenu])

		const handleMentionSelect = useCallback(
			(type: ContextMenuOptionType, value?: string) => {
				if (type === ContextMenuOptionType.NoResults) {
					return
				}

				if (type === ContextMenuOptionType.Mode && value) {
					// Handle mode selection.
					setMode?.(value)
					setInputValue("")
					setShowContextMenu(false)
					vscode.postMessage({ type: "mode", text: value })
					return
				}

				if (type === ContextMenuOptionType.Command && value) {
					// Handle command selection.
					setSelectedMenuIndex(-1)
					setInputValue("")
					setShowContextMenu(false)

					// Insert the command mention into the textarea
					const commandMention = `/${value}`
					setInputValue(commandMention + " ")
					setCursorPosition(commandMention.length + 1)
					setIntendedCursorPosition(commandMention.length + 1)

					// Focus the textarea
					setTimeout(() => {
						if (textAreaRef.current) {
							textAreaRef.current.focus()
						}
					}, 0)
					return
				}

				if (
					type === ContextMenuOptionType.File ||
					type === ContextMenuOptionType.Folder ||
					type === ContextMenuOptionType.Git
				) {
					if (!value) {
						setSelectedType(type)
						setSearchQuery("")
						setSelectedMenuIndex(0)
						return
					}
				}

				setShowContextMenu(false)
				setSelectedType(null)

				if (textAreaRef.current) {
					let insertValue = value || ""

					if (type === ContextMenuOptionType.URL) {
						insertValue = value || ""
					} else if (type === ContextMenuOptionType.File || type === ContextMenuOptionType.Folder) {
						insertValue = value || ""
					} else if (type === ContextMenuOptionType.Problems) {
						insertValue = "problems"
					} else if (type === ContextMenuOptionType.Terminal) {
						insertValue = "terminal"
					} else if (type === ContextMenuOptionType.Git) {
						insertValue = value || ""
					} else if (type === ContextMenuOptionType.Command) {
						insertValue = value ? `/${value}` : ""
					}

					// Determine if this is a slash command selection
					const isSlashCommand = type === ContextMenuOptionType.Mode || type === ContextMenuOptionType.Command

					const { newValue, mentionIndex } = insertMention(
						textAreaRef.current.value,
						cursorPosition,
						insertValue,
						isSlashCommand,
					)

					setInputValue(newValue)
					const newCursorPosition = newValue.indexOf(" ", mentionIndex + insertValue.length) + 1
					setCursorPosition(newCursorPosition)
					setIntendedCursorPosition(newCursorPosition)

					// Scroll to cursor.
					setTimeout(() => {
						if (textAreaRef.current) {
							textAreaRef.current.blur()
							textAreaRef.current.focus()
						}
					}, 0)
				}
			},
			// eslint-disable-next-line react-hooks/exhaustive-deps
			[setInputValue, cursorPosition],
		)

		const handleKeyDown = useCallback(
			(event: React.KeyboardEvent<HTMLTextAreaElement>) => {
				if (showContextMenu) {
					if (event.key === "Escape") {
						setSelectedType(null)
						setSelectedMenuIndex(3) // File by default
						return
					}

					if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						event.preventDefault()
						setSelectedMenuIndex((prevIndex) => {
							const direction = event.key === "ArrowUp" ? -1 : 1
							const options = getContextMenuOptions(
								t,
								searchQuery,
								selectedType,
								queryItems,
								fileSearchResults,
								allModes,
								commands,
							)
							const optionsLength = options.length

							if (optionsLength === 0) return prevIndex

							// Find selectable options (non-URL types)
							const selectableOptions = options.filter(
								(option) =>
									option.type !== ContextMenuOptionType.URL &&
									option.type !== ContextMenuOptionType.NoResults &&
									option.type !== ContextMenuOptionType.SectionHeader,
							)

							if (selectableOptions.length === 0) return -1 // No selectable options

							// Find the index of the next selectable option
							const currentSelectableIndex = selectableOptions.findIndex(
								(option) => option === options[prevIndex],
							)

							const newSelectableIndex =
								(currentSelectableIndex + direction + selectableOptions.length) %
								selectableOptions.length

							// Find the index of the selected option in the original options array
							return options.findIndex((option) => option === selectableOptions[newSelectableIndex])
						})
						return
					}
					if ((event.key === "Enter" || event.key === "Tab") && selectedMenuIndex !== -1) {
						event.preventDefault()
						const selectedOption = getContextMenuOptions(
							t,
							searchQuery,
							selectedType,
							queryItems,
							fileSearchResults,
							allModes,
							commands,
						)[selectedMenuIndex]
						if (
							selectedOption &&
							selectedOption.type !== ContextMenuOptionType.URL &&
							selectedOption.type !== ContextMenuOptionType.NoResults &&
							selectedOption.type !== ContextMenuOptionType.SectionHeader
						) {
							handleMentionSelect(selectedOption.type, selectedOption.value)
						}
						return
					}
				}

				const isComposing = event.nativeEvent?.isComposing ?? false

				// Handle prompt history navigation using custom hook
				if (handleHistoryNavigation(event, showContextMenu, isComposing)) {
					return
				}

				// Handle Enter key based on enterBehavior setting
				if (event.key === "Enter" && !isComposing) {
					const isSubmitKey = enterBehavior === "newline" ? event.ctrlKey || event.metaKey : !event.shiftKey

					if (isSubmitKey) {
						event.preventDefault()
						resetHistoryNavigation()
						if (
							!normalizedInputValue.trim() &&
							selectedImages.length === 0 &&
							!composerMenuOpen &&
							onAcceptPrimaryAction
						) {
							onAcceptPrimaryAction()
						} else {
							onSend()
						}
					}
				}

				if (event.key === "Backspace" && !isComposing) {
					const charBeforeCursor = normalizedInputValue[cursorPosition - 1]
					const charAfterCursor = normalizedInputValue[cursorPosition + 1]

					const charBeforeIsWhitespace =
						charBeforeCursor === " " || charBeforeCursor === "\n" || charBeforeCursor === "\r\n"

					const charAfterIsWhitespace =
						charAfterCursor === " " || charAfterCursor === "\n" || charAfterCursor === "\r\n"

					// Checks if char before cursor is whitespace after a mention.
					if (
						charBeforeIsWhitespace &&
						// "$" is added to ensure the match occurs at the end of the string.
						normalizedInputValue.slice(0, cursorPosition - 1).match(new RegExp(mentionRegex.source + "$"))
					) {
						const newCursorPosition = cursorPosition - 1
						// If mention is followed by another word, then instead
						// of deleting the space separating them we just move
						// the cursor to the end of the mention.
						if (!charAfterIsWhitespace) {
							event.preventDefault()
							textAreaRef.current?.setSelectionRange(newCursorPosition, newCursorPosition)
							setCursorPosition(newCursorPosition)
						}

						setCursorPosition(newCursorPosition)
						setJustDeletedSpaceAfterMention(true)
					} else if (justDeletedSpaceAfterMention) {
						const { newText, newPosition } = removeMention(normalizedInputValue, cursorPosition)

						if (newText !== normalizedInputValue) {
							event.preventDefault()
							setInputValue(newText)
							setIntendedCursorPosition(newPosition) // Store the new cursor position in state
						}

						setJustDeletedSpaceAfterMention(false)
						setShowContextMenu(false)
					} else {
						setJustDeletedSpaceAfterMention(false)
					}
				}
			},
			[
				onSend,
				onAcceptPrimaryAction,
				composerMenuOpen,
				selectedImages.length,
				showContextMenu,
				searchQuery,
				selectedMenuIndex,
				handleMentionSelect,
				selectedType,
				normalizedInputValue,
				cursorPosition,
				setInputValue,
				justDeletedSpaceAfterMention,
				queryItems,
				allModes,
				fileSearchResults,
				handleHistoryNavigation,
				resetHistoryNavigation,
				commands,
				enterBehavior,
				t,
			],
		)

		useLayoutEffect(() => {
			if (intendedCursorPosition !== null && textAreaRef.current) {
				textAreaRef.current.setSelectionRange(intendedCursorPosition, intendedCursorPosition)
				setIntendedCursorPosition(null) // Reset the state.
			}
		}, [normalizedInputValue, intendedCursorPosition])

		// Ref to store the search timeout.
		const searchTimeoutRef = useRef<NodeJS.Timeout | null>(null)

		const handleInputChange = useCallback(
			(e: React.ChangeEvent<HTMLTextAreaElement>) => {
				const newValue = e.target.value
				const inputType = e.nativeEvent instanceof InputEvent ? e.nativeEvent.inputType : ""
				if (setInputValueWithSegments && inputType.startsWith("history")) {
					// Undo and redo bring back older text with unknown origin. The whole draft is generated.
					setInputValueWithSegments(newValue, generatedSegments(newValue))
				} else if (programmaticInsertRef.current) {
					programmaticInsertRef.current = false
					setInputValueProgrammatic(newValue)
				} else {
					setInputValue(newValue)
				}

				// Reset history navigation when user types
				resetOnInputChange()

				const newCursorPosition = e.target.selectionStart
				setCursorPosition(newCursorPosition)

				const showMenu = shouldShowContextMenu(newValue, newCursorPosition)
				setShowContextMenu(showMenu)

				if (showMenu) {
					if (newValue.startsWith("/") && !newValue.includes(" ")) {
						// Handle slash command - request fresh commands
						const query = newValue
						setSearchQuery(query)
						// Set to first selectable item (skip section headers)
						setSelectedMenuIndex(1) // Section header is at 0, first command is at 1
						// Request commands fresh each time slash menu is shown
						vscode.postMessage({ type: "requestCommands" })
					} else {
						// Existing @ mention handling.
						const lastAtIndex = newValue.lastIndexOf("@", newCursorPosition - 1)
						const query = newValue.slice(lastAtIndex + 1, newCursorPosition)
						setSearchQuery(query)

						// Send file search request if query is not empty.
						if (query.length > 0) {
							setSelectedMenuIndex(0)

							// Don't clear results until we have new ones. This
							// prevents flickering.

							// Clear any existing timeout.
							if (searchTimeoutRef.current) {
								clearTimeout(searchTimeoutRef.current)
							}

							// Set a timeout to debounce the search requests.
							searchTimeoutRef.current = setTimeout(() => {
								// Generate a request ID for this search.
								const reqId = Math.random().toString(36).substring(2, 9)
								setSearchRequestId(reqId)
								setSearchLoading(true)

								// Send message to extension to search files.
								vscode.postMessage({
									type: "searchFiles",
									query: unescapeSpaces(query),
									requestId: reqId,
								})
							}, 200) // 200ms debounce.
						} else {
							setSelectedMenuIndex(3) // Set to "File" option by default.
						}
					}
				} else {
					setSearchQuery("")
					setSelectedMenuIndex(-1)
					setFileSearchResults([]) // Clear file search results.
				}
			},
			[
				setInputValue,
				setInputValueProgrammatic,
				setInputValueWithSegments,
				setSearchRequestId,
				setFileSearchResults,
				setSearchLoading,
				resetOnInputChange,
			],
		)

		useEffect(() => {
			if (!showContextMenu) {
				setSelectedType(null)
			}
		}, [showContextMenu])

		const handleBlur = useCallback(() => {
			// Only hide the context menu if the user didn't click on it.
			if (!isMouseDownOnMenu) {
				setShowContextMenu(false)
			}
		}, [isMouseDownOnMenu])

		const handlePaste = useCallback(
			async (e: React.ClipboardEvent) => {
				const items = e.clipboardData.items

				const pastedText = e.clipboardData.getData("text")
				// Check if the pasted content is a URL, add space after so user
				// can easily delete if they don't want it.
				const urlRegex = /^\S+:\/\/\S+$/
				if (urlRegex.test(pastedText.trim())) {
					e.preventDefault()
					const trimmedUrl = pastedText.trim()
					const newValue =
						normalizedInputValue.slice(0, cursorPosition) +
						trimmedUrl +
						" " +
						normalizedInputValue.slice(cursorPosition)
					setInputValue(newValue)
					const newCursorPosition = cursorPosition + trimmedUrl.length + 1
					setCursorPosition(newCursorPosition)
					setIntendedCursorPosition(newCursorPosition)
					setShowContextMenu(false)

					// Scroll to new cursor position.
					setTimeout(() => {
						if (textAreaRef.current) {
							textAreaRef.current.blur()
							textAreaRef.current.focus()
						}
					}, 0)

					return
				}

				const acceptedTypes = ["png", "jpeg", "webp"]

				const imageItems = Array.from(items).filter((item) => {
					const [type, subtype] = item.type.split("/")
					return type === "image" && acceptedTypes.includes(subtype)
				})

				if (!shouldDisableImages && imageItems.length > 0) {
					e.preventDefault()

					const imagePromises = imageItems.map((item) => {
						return new Promise<string | null>((resolve) => {
							const blob = item.getAsFile()

							if (!blob) {
								resolve(null)
								return
							}

							const reader = new FileReader()

							reader.onloadend = () => {
								if (reader.error) {
									console.error(t("chat:errorReadingFile"), reader.error)
									resolve(null)
								} else {
									const result = reader.result
									resolve(typeof result === "string" ? result : null)
								}
							}

							reader.readAsDataURL(blob)
						})
					})

					const imageDataArray = await Promise.all(imagePromises)
					const dataUrls = imageDataArray.filter((dataUrl): dataUrl is string => dataUrl !== null)

					if (dataUrls.length > 0) {
						setSelectedImages((prevImages) => [...prevImages, ...dataUrls].slice(0, MAX_IMAGES_PER_MESSAGE))
					} else {
						console.warn(t("chat:noValidImages"))
					}
				}
			},
			[shouldDisableImages, setSelectedImages, cursorPosition, setInputValue, normalizedInputValue, t],
		)

		const handleMenuMouseDown = useCallback(() => {
			setIsMouseDownOnMenu(true)
		}, [])

		const updateHighlights = useCallback(() => {
			if (!textAreaRef.current || !highlightLayerRef.current) return

			const text = textAreaRef.current.value

			// Helper function to check if a command is valid
			const isValidCommand = (commandName: string): boolean => {
				return commands?.some((cmd) => cmd.name === commandName) || false
			}

			// Process the text to highlight mentions and valid commands
			let processedText = text
				.replace(/\n$/, "\n\n")
				.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] || c)
				.replace(mentionRegexGlobal, '<mark class="mention-context-textarea-highlight">$&</mark>')

			// Custom replacement for commands - only highlight valid ones
			processedText = processedText.replace(commandRegexGlobal, (match, commandName) => {
				// Only highlight if the command exists in the valid commands list
				if (isValidCommand(commandName)) {
					// Check if the match starts with a space
					const startsWithSpace = match.startsWith(" ")
					const commandPart = `/${commandName}`

					if (startsWithSpace) {
						// Keep the space but only highlight the command part
						return ` <mark class="mention-context-textarea-highlight">${commandPart}</mark>`
					} else {
						// Highlight the entire command (starts at beginning of line)
						return `<mark class="mention-context-textarea-highlight">${commandPart}</mark>`
					}
				}
				return match // Return unhighlighted if command is not valid
			})

			highlightLayerRef.current.innerHTML = processedText

			highlightLayerRef.current.scrollTop = textAreaRef.current.scrollTop
			highlightLayerRef.current.scrollLeft = textAreaRef.current.scrollLeft
		}, [commands])

		useLayoutEffect(() => {
			updateHighlights()
		}, [normalizedInputValue, updateHighlights])

		const updateCursorPosition = useCallback(() => {
			if (textAreaRef.current) {
				setCursorPosition(textAreaRef.current.selectionStart)
			}
		}, [])

		const handleKeyUp = useCallback(
			(e: React.KeyboardEvent<HTMLTextAreaElement>) => {
				if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
					updateCursorPosition()
				}
			},
			[updateCursorPosition],
		)

		const insertMentionPaths = useCallback(
			(lines: string[], ensureLeadingSpace = false) => {
				if (lines.length === 0) {
					return
				}

				const before = normalizedInputValue.slice(0, cursorPosition)
				let inserted = ensureLeadingSpace && before && !/\s$/.test(before) ? " " : ""

				// Using a standard for loop instead of forEach for potential performance gains.
				for (let i = 0; i < lines.length; i++) {
					// Convert each path to a mention-friendly format
					inserted += convertToMentionPath(lines[i], cwd)

					// Add space after each mention except the last one
					if (i < lines.length - 1) {
						inserted += " "
					}
				}

				// Add space after the last mention and append the rest of the input
				inserted += " "
				const newValue = before + inserted + normalizedInputValue.slice(cursorPosition)
				const newCursorPosition = before.length + inserted.length
				setInputValue(newValue)
				setCursorPosition(newCursorPosition)
				setIntendedCursorPosition(newCursorPosition)
			},
			[cursorPosition, cwd, normalizedInputValue, setInputValue],
		)

		const handleDrop = useCallback(
			async (e: React.DragEvent<HTMLDivElement>) => {
				e.preventDefault()
				setIsDraggingOver(false)

				const textFieldList = e.dataTransfer.getData("text")
				const textUriList = e.dataTransfer.getData("application/vnd.code.uri-list")
				// When textFieldList is empty, it may attempt to use textUriList obtained from drag-and-drop tabs; if not empty, it will use textFieldList.
				const text = textFieldList || textUriList
				if (text) {
					// Split text on newlines to handle multiple files
					const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "")
					insertMentionPaths(lines)
					return
				}

				const files = Array.from(e.dataTransfer.files)

				if (files.length > 0) {
					const acceptedTypes = ["png", "jpeg", "webp"]

					const imageFiles = files.filter((file) => {
						const [type, subtype] = file.type.split("/")
						return type === "image" && acceptedTypes.includes(subtype)
					})

					if (!shouldDisableImages && imageFiles.length > 0) {
						const imagePromises = imageFiles.map((file) => {
							return new Promise<string | null>((resolve) => {
								const reader = new FileReader()

								reader.onloadend = () => {
									if (reader.error) {
										console.error(t("chat:errorReadingFile"), reader.error)
										resolve(null)
									} else {
										const result = reader.result
										resolve(typeof result === "string" ? result : null)
									}
								}

								reader.readAsDataURL(file)
							})
						})

						const imageDataArray = await Promise.all(imagePromises)
						const dataUrls = imageDataArray.filter((dataUrl): dataUrl is string => dataUrl !== null)

						if (dataUrls.length > 0) {
							setSelectedImages((prevImages) =>
								[...prevImages, ...dataUrls].slice(0, MAX_IMAGES_PER_MESSAGE),
							)

							if (typeof vscode !== "undefined") {
								vscode.postMessage({ type: "draggedImages", dataUrls: dataUrls })
							}
						} else {
							console.warn(t("chat:noValidImages"))
						}
					}
				}
			},
			[insertMentionPaths, shouldDisableImages, setSelectedImages, t],
		)

		const [isTtsPlaying, setIsTtsPlaying] = useState(false)
		const [moreMenuOpen, setMoreMenuOpen] = useState(false)
		const portalContainer = useRooPortal("roo-portal")
		const composerCardRef = useRef<HTMLDivElement>(null)
		const [composerWidth, setComposerWidth] = useState<number | null>(null)

		useEffect(() => {
			const element = composerCardRef.current
			if (!element || typeof ResizeObserver === "undefined") return
			const observer = new ResizeObserver(([entry]) => {
				setComposerWidth(entry.contentRect.width)
			})
			observer.observe(element)
			return () => observer.disconnect()
		}, [])
		const focusEditorAfterMenu = useRef(false)

		const openMentionMenu = (targetType: ContextMenuOptionType | null) => {
			const editor = textAreaRef.current
			if (!editor) return

			const before = normalizedInputValue.slice(0, editor.selectionEnd)
			const after = normalizedInputValue.slice(editor.selectionEnd)
			const prefix = before.endsWith("@") ? before : `${before}${before && !/\s$/.test(before) ? " " : ""}@`
			// Separate the mention query from any text already present after the cursor.
			const suffix = after && !/^\s/.test(after) ? ` ${after}` : after
			setInputValue(prefix + suffix)
			setCursorPosition(prefix.length)
			setIntendedCursorPosition(prefix.length)
			setSearchQuery("")
			setSelectedMenuIndex(targetType === null ? 3 : 0)
			setSelectedType(targetType)
			setShowContextMenu(true)
			focusEditorAfterMenu.current = true
			setComposerMenuOpen(false)
		}

		const openActionsMenu = () => {
			const editor = textAreaRef.current
			if (!editor) return

			const trimmedStart = normalizedInputValue.trimStart()
			const nextValue = trimmedStart.startsWith("/") ? trimmedStart : trimmedStart ? `/${trimmedStart}` : "/"
			setInputValue(nextValue)
			setCursorPosition(1)
			setIntendedCursorPosition(1)
			setSearchQuery("/")
			setSelectedMenuIndex(1)
			setSelectedType(null)
			setShowContextMenu(true)
			vscode.postMessage({ type: "requestCommands" })
			focusEditorAfterMenu.current = true
			setComposerMenuOpen(false)
		}

		useEvent("message", (event: MessageEvent) => {
			const message: ExtensionMessage = event.data

			if (message.type === "ttsStart") {
				setIsTtsPlaying(true)
			} else if (message.type === "ttsStop") {
				setIsTtsPlaying(false)
			} else if (message.type === "selectedFiles" && !isEditMode && message.context !== "edit") {
				if (message.filePaths?.length) {
					insertMentionPaths(message.filePaths, true)
				}
				if (message.images?.length || message.filePaths?.length) {
					setTimeout(() => textAreaRef.current?.focus(), 0)
				}
			}
		})

		const showStop = !isEditMode && isStreaming
		const sendLabel = showStop
			? t("chat:stop.title")
			: t("chat:pressToSend", { keyCombination: sendKeyCombination })
		const sendDisabled = !showStop && !hasInputContent

		const { id: selectedModelId, info: selectedModelInfo } = useSelectedModel(apiConfiguration)
		const modelLabel = selectedModelInfo?.displayName ?? selectedModelId ?? ""
		const hasReasoningOptions = useMemo(
			() =>
				getReasoningEffortOptions(
					selectedModelInfo?.supportsReasoningEffort as boolean | ReasoningEffortOption[] | undefined,
					selectedModelInfo?.requiredReasoningEffort,
				).length > 0,
			[selectedModelInfo?.supportsReasoningEffort, selectedModelInfo?.requiredReasoningEffort],
		)
		const hasEnqueueButton = Boolean(showStop && hasInputContent && onEnqueueMessage)
		const toolbarLayout = useMemo(
			() =>
				computeComposerToolbarLayout({
					composerWidth,
					modelLabel,
					profileLabelLength: displayName.length,
					hasMode: Boolean(mode),
					hasReasoning: hasReasoningOptions,
					isEditMode,
					hasEnqueue: hasEnqueueButton,
				}),
			[composerWidth, modelLabel, displayName.length, mode, hasReasoningOptions, isEditMode, hasEnqueueButton],
		)
		const hasOverflowControls =
			(Boolean(mode) && !toolbarLayout.showMode) ||
			!toolbarLayout.showProfile ||
			(hasReasoningOptions && !toolbarLayout.showReasoning)

		const handleModeChange = useCallback(
			(value: Mode) => {
				setMode?.(value)
				vscode.postMessage({ type: "mode", text: value })
			},
			[setMode],
		)

		// Helper function to handle API config change
		const handleApiConfigChange = useCallback((value: string) => {
			vscode.postMessage({ type: "loadApiConfigurationById", text: value })
		}, [])

		const handleToggleLockApiConfig = useCallback(() => {
			const newValue = !lockApiConfigAcrossModes
			vscode.postMessage({ type: "lockApiConfigAcrossModes", bool: newValue })
		}, [lockApiConfigAcrossModes])

		return (
			<div
				ref={composerCardRef}
				className={cn(
					"relative min-w-0 rounded-xl border border-vscode-foreground/10 bg-vscode-foreground/5 p-1.5",
					isEditMode ? "w-full" : "mx-2.5 mb-3",
				)}>
				<div
					className={cn(
						"zoo-composer-card @container/composer min-w-0 rounded-[10px] border bg-vscode-editor-background focus-within:border-vscode-focusBorder",
						isDraggingOver ? "border-dashed border-vscode-focusBorder" : "border-vscode-foreground/15",
					)}>
					<div
						className="chat-text-area relative flex flex-col"
						onDrop={handleDrop}
						onDragOver={(e) => {
							// Accept file drags from the OS file manager, the VS Code
							// Explorer, and editor tabs without requiring Shift. In-webview
							// text drags, such as moving a selection inside the input, keep
							// the browser's native drop behavior unless Shift is held.
							if (!e.shiftKey && !isFileDrag(e.dataTransfer)) {
								setIsDraggingOver(false)
								return
							}

							e.preventDefault()
							setIsDraggingOver(true)
							e.dataTransfer.dropEffect = "copy"
						}}
						onDragLeave={(e) => {
							e.preventDefault()
							const rect = e.currentTarget.getBoundingClientRect()

							if (
								e.clientX <= rect.left ||
								e.clientX >= rect.right ||
								e.clientY <= rect.top ||
								e.clientY >= rect.bottom
							) {
								setIsDraggingOver(false)
							}
						}}>
						{showContextMenu && (
							<div
								ref={contextMenuContainerRef}
								className={cn(
									"absolute",
									"bottom-full",
									isEditMode ? "left-6" : "left-0",
									"right-0",
									"z-[1000]",
									isEditMode ? "-mb-3" : "mb-2",
									"filter",
									"drop-shadow-md",
								)}>
								<ContextMenu
									onSelect={handleMentionSelect}
									searchQuery={searchQuery}
									inputValue={normalizedInputValue}
									onMouseDown={handleMenuMouseDown}
									selectedIndex={selectedMenuIndex}
									setSelectedIndex={setSelectedMenuIndex}
									selectedType={selectedType}
									queryItems={queryItems}
									modes={allModes}
									loading={searchLoading}
									dynamicSearchResults={fileSearchResults}
									commands={commands}
								/>
							</div>
						)}

						{selectedImages.length > 0 && (
							<Thumbnails
								images={selectedImages}
								setImages={setSelectedImages}
								style={{
									// Previews sit above the input, aligned with its text.
									padding: "10px 12px 0",
								}}
							/>
						)}

						<div className="relative flex min-h-0 overflow-hidden rounded-t-[9px]">
							<div
								ref={highlightLayerRef}
								data-testid="highlight-layer"
								aria-hidden="true"
								className={cn(
									COMPOSER_TEXT,
									selectedImages.length > 0 ? "pt-2" : "pt-3",
									"pointer-events-none absolute inset-0 z-10 overflow-hidden whitespace-pre-wrap break-words text-transparent forced-color-adjust-none",
								)}
							/>
							<DynamicTextArea
								ref={(el) => {
									if (typeof ref === "function") {
										ref(el)
									} else if (ref) {
										ref.current = el
									}
									textAreaRef.current = el
								}}
								value={normalizedInputValue}
								onChange={(e) => {
									handleInputChange(e)
									updateHighlights()
								}}
								onKeyDown={(e) => {
									// Handle ESC to cancel in edit mode
									if (isEditMode && e.key === "Escape" && !e.nativeEvent?.isComposing) {
										e.preventDefault()
										onCancel?.()
										return
									}
									handleKeyDown(e)
								}}
								onKeyUp={handleKeyUp}
								onBlur={handleBlur}
								onPaste={handlePaste}
								onSelect={updateCursorPosition}
								onMouseUp={updateCursorPosition}
								onHeightChange={onHeightChange}
								placeholder={placeholderText}
								aria-label={placeholderText}
								minRows={1}
								maxRows={15}
								autoFocus={document.hasFocus()}
								className={cn(
									COMPOSER_TEXT,
									selectedImages.length > 0 ? "pt-2" : "pt-3",
									"box-border min-h-[40px] w-full resize-none overflow-x-hidden overflow-y-auto border-0 bg-transparent text-vscode-input-foreground placeholder:text-vscode-descriptionForeground focus:outline-0 scrollbar-none scrollbar-hide",
									isDraggingOver && "bg-vscode-focusBorder/5",
								)}
								onScroll={() => updateHighlights()}
							/>
						</div>
					</div>

					<div
						data-testid="composer-toolbar"
						className="flex min-w-0 flex-nowrap items-center gap-1 px-2 pb-2 @min-[480px]/composer:gap-1.5 @min-[480px]/composer:px-4">
						<Popover open={composerMenuOpen} onOpenChange={setComposerMenuOpen}>
							<PopoverTrigger
								data-testid="composer-overflow-trigger"
								aria-label={t("chat:composerActions")}
								aria-busy={isEnhancingPrompt}
								title={isEnhancingPrompt ? t("chat:enhancePrompt") : t("chat:composerActions")}
								className={COMPOSER_ICON_BUTTON}>
								{isEnhancingPrompt ? (
									<Loader2 className="size-4 animate-spin" />
								) : (
									<Plus className="size-4" />
								)}
							</PopoverTrigger>
							<PopoverContent
								data-testid="composer-actions-menu"
								aria-label={t("chat:composerActions")}
								side="top"
								align="start"
								sideOffset={8}
								collisionPadding={8}
								container={portalContainer}
								onOpenAutoFocus={(e) => e.preventDefault()}
								onCloseAutoFocus={(event) => {
									if (focusEditorAfterMenu.current) {
										focusEditorAfterMenu.current = false
										event.preventDefault()
										textAreaRef.current?.focus()
									}
								}}
								className={cn(
									chatMenuBoundsClassName,
									chatMenuSurfaceClassName,
									"w-[min(13rem,calc(100vw-16px))] p-1.5",
								)}>
								<button
									type="button"
									onClick={() => {
										setComposerMenuOpen(false)
										;(onSelectFiles ?? onSelectImages)()
									}}
									className={COMPOSER_MENU_BUTTON}>
									<Paperclip className={COMPOSER_MENU_ICON} />
									{t("chat:composerMenu.files")}
								</button>
								<button
									type="button"
									onClick={() => openMentionMenu(ContextMenuOptionType.Folder)}
									className={COMPOSER_MENU_BUTTON}>
									<Folder className={COMPOSER_MENU_ICON} />
									{t("chat:composerMenu.folder")}
								</button>
								<button
									type="button"
									onClick={() => openMentionMenu(null)}
									className={COMPOSER_MENU_BUTTON}>
									<AtSign className={COMPOSER_MENU_ICON} />
									{t("chat:composerMenu.mentions")}
								</button>
								<button type="button" onClick={openActionsMenu} className={COMPOSER_MENU_BUTTON}>
									<SquarePen className={COMPOSER_MENU_ICON} />
									{t("chat:composerMenu.actions")}
								</button>
								<button
									type="button"
									onClick={handleEnhancePrompt}
									disabled={isEnhancingPrompt}
									className={cn(COMPOSER_MENU_BUTTON, isEnhancingPrompt && "cursor-wait opacity-60")}>
									{isEnhancingPrompt ? (
										<Loader2 className={cn(COMPOSER_MENU_ICON, "animate-spin")} />
									) : (
										<Sparkles className={COMPOSER_MENU_ICON} />
									)}
									{t("chat:enhancePrompt")}
								</button>
								<button
									type="button"
									onClick={() => {
										const nextEnabled = !(browserToolEnabled ?? true)
										setBrowserToolEnabled(nextEnabled)
										vscode.postMessage({
											type: "updateSettings",
											updatedSettings: { browserToolEnabled: nextEnabled },
										})
										setComposerMenuOpen(false)
									}}
									className={cn(COMPOSER_MENU_BUTTON, "justify-between")}>
									<span className="flex items-center gap-2.5">
										<Globe className={COMPOSER_MENU_ICON} />
										{t("chat:composerMenu.browser")}
									</span>
									<span
										className={cn(
											"text-[11px] font-medium px-1.5 py-0.5 rounded",
											(browserToolEnabled ?? true)
												? "text-vscode-charts-green bg-vscode-charts-green/15"
												: "text-vscode-descriptionForeground bg-vscode-badge-background/50",
										)}>
										{(browserToolEnabled ?? true)
											? t("chat:composerMenu.browserOn")
											: t("chat:composerMenu.browserOff")}
									</span>
								</button>
								<button
									type="button"
									onClick={() => {
										const nextEnabled = !(
											terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED
										)
										setTerminalSandboxEnabled?.(nextEnabled)
										vscode.postMessage({
											type: "updateSettings",
											updatedSettings: { terminalSandboxEnabled: nextEnabled },
										})
										setComposerMenuOpen(false)
									}}
									className={cn(COMPOSER_MENU_BUTTON, "justify-between")}>
									<span className="flex items-center gap-2.5">
										<Shield className={COMPOSER_MENU_ICON} />
										{t("chat:composerMenu.sandbox")}
									</span>
									<span
										className={cn(
											"text-[11px] font-medium px-1.5 py-0.5 rounded",
											(terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED)
												? "text-vscode-charts-green bg-vscode-charts-green/15"
												: "text-vscode-descriptionForeground bg-vscode-badge-background/50",
										)}>
										{(terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED)
											? t("chat:composerMenu.sandboxOn")
											: t("chat:composerMenu.sandboxOff")}
									</span>
								</button>
								{isTtsPlaying && (
									<div className="mt-1 border-t border-zoo-composer-menu-border pt-1">
										<button
											type="button"
											onClick={() => vscode.postMessage({ type: "stopTts" })}
											className={COMPOSER_MENU_BUTTON}>
											<VolumeX className={COMPOSER_MENU_ICON} />
											{t("chat:stopTts")}
										</button>
									</div>
								)}
								<div className="mt-1 border-t border-zoo-composer-menu-border pt-1">
									{!isEditMode && (
										<div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
											<span className="text-[13px] text-vscode-foreground">
												{t("chat:indexingStatus.status")}
											</span>
											<IndexingStatusBadge />
										</div>
									)}
									{!zooCodeIsAuthenticated ? (
										<a
											href={zooCodeAuthUrl}
											onClick={() => setComposerMenuOpen(false)}
											className={COMPOSER_MENU_BUTTON}>
											<LogIn className={COMPOSER_MENU_ICON} />
											{t("chat:zooCodeAuth.signIn")}
										</a>
									) : (
										<>
											<a
												href={`${zooCodeBaseUrl || "https://www.zoocode.dev"}/dashboard`}
												onClick={() => setComposerMenuOpen(false)}
												className={COMPOSER_MENU_BUTTON}>
												<SquareArrowOutUpRight className={COMPOSER_MENU_ICON} />
												{t("chat:zooCodeAuth.goToDashboard")}
											</a>
											<button
												type="button"
												onClick={() => {
													vscode.postMessage({ type: "zooCodeSignOut" })
													setComposerMenuOpen(false)
												}}
												className={cn(COMPOSER_MENU_BUTTON, "text-vscode-errorForeground")}>
												<LogOut className={COMPOSER_MENU_ICON} />
												{t("chat:zooCodeAuth.signOut")}
											</button>
										</>
									)}
								</div>
							</PopoverContent>
						</Popover>
						{hasOverflowControls && (
							<Popover open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
								<PopoverTrigger
									data-testid="composer-more-trigger"
									aria-label={t("chat:composerActions")}
									title={t("chat:composerActions")}
									className={COMPOSER_ICON_BUTTON}>
									<Ellipsis className="size-4" />
								</PopoverTrigger>
								<PopoverContent
									data-testid="composer-more-menu"
									aria-label={t("chat:composerActions")}
									side="top"
									align="start"
									sideOffset={8}
									collisionPadding={8}
									container={portalContainer}
									onOpenAutoFocus={(e) => e.preventDefault()}
									onCloseAutoFocus={(e) => e.preventDefault()}
									className={cn(
										chatMenuBoundsClassName,
										chatMenuSurfaceClassName,
										"grid w-[min(14rem,calc(100vw-16px))] gap-1 p-1.5",
									)}>
									{mode && !toolbarLayout.showMode && (
										<ModeSelector
											value={mode}
											title={t("chat:selectMode")}
											onChange={handleModeChange}
											triggerClassName={COMPOSER_MENU_BUTTON}
											modeShortcutText={modeShortcutText ?? ""}
											customModes={customModes}
											customModePrompts={customModePrompts}
											hideTooltip
											menuClassName="z-[60]"
										/>
									)}
									{!toolbarLayout.showProfile && (
										<ApiConfigSelector
											value={currentConfigId}
											displayName={displayName}
											disabled={selectApiConfigDisabled}
											title={t("chat:selectProfile")}
											onChange={handleApiConfigChange}
											triggerClassName={COMPOSER_MENU_BUTTON}
											alwaysShowName
											listApiConfigMeta={listApiConfigMeta || []}
											pinnedApiConfigs={pinnedApiConfigs}
											togglePinnedApiConfig={togglePinnedApiConfig}
											lockApiConfigAcrossModes={!!lockApiConfigAcrossModes}
											onToggleLockApiConfig={handleToggleLockApiConfig}
											menuClassName="z-[60]"
										/>
									)}
									{hasReasoningOptions && !toolbarLayout.showReasoning && (
										<ReasoningEffortSelector
											apiConfiguration={apiConfiguration}
											disabled={selectApiConfigDisabled}
											title={t("settings:providers.reasoningEffort.label")}
											triggerClassName={COMPOSER_MENU_BUTTON}
											compact={false}
											menuClassName="z-[60]"
										/>
									)}
								</PopoverContent>
							</Popover>
						)}
						{toolbarLayout.showMode && mode && (
							<ModeSelector
								value={mode}
								title={t("chat:selectMode")}
								onChange={handleModeChange}
								triggerClassName={cn(COMPOSER_TRIGGER, "max-w-28 shrink-0")}
								modeShortcutText={modeShortcutText ?? ""}
								customModes={customModes}
								customModePrompts={customModePrompts}
								iconOnly={toolbarLayout.compactMode}
							/>
						)}
						<AutoApproveDropdown
							composer
							compact={toolbarLayout.compactAutoApprove}
							triggerClassName={cn(COMPOSER_TRIGGER, "max-w-40 shrink-0")}
						/>
						<div className="flex min-w-0 flex-1 items-center justify-end gap-1">
							{toolbarLayout.showProfile && (
								<ApiConfigSelector
									value={currentConfigId}
									displayName={displayName}
									disabled={selectApiConfigDisabled}
									title={t("chat:selectProfile")}
									onChange={handleApiConfigChange}
									triggerClassName={cn(COMPOSER_TRIGGER, "max-w-24 shrink-0")}
									iconOnly={toolbarLayout.compactProfile}
									listApiConfigMeta={listApiConfigMeta || []}
									pinnedApiConfigs={pinnedApiConfigs}
									togglePinnedApiConfig={togglePinnedApiConfig}
									lockApiConfigAcrossModes={!!lockApiConfigAcrossModes}
									onToggleLockApiConfig={handleToggleLockApiConfig}
								/>
							)}
							<ModelSelector
								key={`model:${currentConfigId}:${apiConfiguration.apiProvider}`}
								apiConfiguration={apiConfiguration}
								disabled={selectApiConfigDisabled}
								title={t("chat:selectModel")}
								iconOnly={toolbarLayout.compactModel}
								triggerClassName={cn(COMPOSER_TRIGGER, "max-w-full min-w-0")}
							/>
							{toolbarLayout.showReasoning && (
								<ReasoningEffortSelector
									key={`effort:${currentConfigId}:${apiConfiguration.apiProvider}`}
									apiConfiguration={apiConfiguration}
									disabled={selectApiConfigDisabled}
									title={t("settings:providers.reasoningEffort.label")}
									triggerClassName={cn(COMPOSER_TRIGGER, "max-w-28 shrink-0")}
									compact={toolbarLayout.compactReasoning}
								/>
							)}
						</div>
						{isEditMode && (
							<StandardTooltip content={t("chat:cancel.title")} className={chatTriggerTooltipClassName}>
								<button
									type="button"
									aria-label={t("chat:cancel.title")}
									onClick={onCancel}
									className={COMPOSER_ICON_BUTTON}>
									<X className="size-4" />
								</button>
							</StandardTooltip>
						)}
						{showStop && hasInputContent && onEnqueueMessage && (
							<StandardTooltip content={t("chat:enqueueMessage")} className={chatTriggerTooltipClassName}>
								<button
									type="button"
									aria-label={t("chat:enqueueMessage")}
									onClick={onEnqueueMessage}
									className={COMPOSER_ICON_BUTTON}>
									<ListEnd className="size-4" />
								</button>
							</StandardTooltip>
						)}
						<StandardTooltip content={sendLabel} className={chatTriggerTooltipClassName}>
							<button
								type="button"
								data-testid="composer-send"
								aria-label={sendLabel}
								disabled={sendDisabled}
								onClick={showStop ? onStop : onSend}
								className="inline-flex size-7 shrink-0 items-center justify-center rounded-full border-0 bg-vscode-button-background text-vscode-button-foreground enabled:cursor-pointer enabled:hover:bg-vscode-button-hoverBackground focus:outline-none focus-visible:ring-1 focus-visible:ring-vscode-focusBorder disabled:opacity-50 @max-[250px]/composer:ml-auto">
								{showStop ? (
									<Square className="size-3 stroke-none fill-current" />
								) : (
									<ArrowRight className="size-4" />
								)}
							</button>
						</StandardTooltip>
					</div>
				</div>
			</div>
		)
	},
)
