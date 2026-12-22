import { useState } from "react"
import { ArrowDownToLine, ArrowRight, ChevronDown, ChevronUp, Pencil, Trash2 } from "lucide-react"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import type { MentionSegment, QueuedMessage } from "@roo-code/types"
import { applyEdit, generatedSegments, normalizeSegments } from "@roo/mentionSegments"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@src/components/ui"
import { cn } from "@/lib/utils"

import Thumbnails from "../common/Thumbnails"
import { Mention } from "./Mention"

interface QueuedMessagesProps {
	queue: QueuedMessage[]
	onRemove: (index: number) => void
	onUpdate: (index: number, newText: string, segments: MentionSegment[]) => void
	onSendNow?: (index: number) => void
	onMoveToInput?: (index: number) => void
}

type EditState = { isEditing: boolean; value: string; segments: MentionSegment[] }

const ACTION_ICON_BUTTON =
	"inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.08] hover:text-vscode-foreground cursor-pointer transition-colors"

export const QueuedMessages = ({ queue, onRemove, onUpdate, onSendNow, onMoveToInput }: QueuedMessagesProps) => {
	const { t } = useAppTranslation()
	const [expanded, setExpanded] = useState(true)
	const [editingStates, setEditingStates] = useState<Record<string, EditState>>({})

	if (queue.length === 0) {
		return null
	}

	const getEditState = (message: QueuedMessage): EditState =>
		editingStates[message.id] || {
			isEditing: false,
			value: message.text,
			segments: normalizeSegments(message.text, message.segments),
		}

	const setEditState = (message: QueuedMessage, isEditing: boolean, value: string, segments: MentionSegment[]) => {
		setEditingStates((prev) => ({ ...prev, [message.id]: { isEditing, value, segments } }))
	}

	// Tag each input event here. The saved text alone cannot show which parts the user typed.
	const handleChange = (message: QueuedMessage, previous: EditState, e: React.ChangeEvent<HTMLTextAreaElement>) => {
		const value = e.target.value
		const inputType = e.nativeEvent instanceof InputEvent ? e.nativeEvent.inputType : ""
		// Undo and redo bring back older text with unknown origin. The whole text is generated.
		const segments = inputType.startsWith("history")
			? generatedSegments(value)
			: applyEdit(previous.segments, previous.value, value)
		setEditState(message, true, value, segments)
	}

	const handleSaveEdit = (index: number, message: QueuedMessage, state: EditState) => {
		onUpdate(index, state.value, state.segments)
		setEditState(message, false, state.value, state.segments)
	}

	const startEditing = (message: QueuedMessage) => {
		setEditState(message, true, message.text, normalizeSegments(message.text, message.segments))
	}

	return (
		<Collapsible
			open={expanded}
			onOpenChange={setExpanded}
			data-testid="queued-messages"
			className="shrink-0 mx-3 mb-1.5 rounded-[12px] border border-vscode-panel-border bg-vscode-foreground/[0.03] overflow-hidden">
			<CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2 border-0 bg-transparent text-left cursor-pointer hover:bg-vscode-foreground/[0.03] transition-colors">
				<div className="flex min-w-0 items-center gap-2">
					<span className="text-xs font-medium text-vscode-foreground/85 truncate">
						{t("chat:queuedMessages.title")}
					</span>
					<span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-vscode-foreground/10 px-1.5 text-[10px] font-medium tabular-nums text-vscode-foreground/80">
						{queue.length}
					</span>
				</div>
				{expanded ? (
					<ChevronUp className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden />
				) : (
					<ChevronDown className="size-3.5 shrink-0 text-vscode-descriptionForeground" aria-hidden />
				)}
			</CollapsibleTrigger>

			<CollapsibleContent>
				<div className="scrollable max-h-[240px] overflow-y-auto overscroll-contain divide-y divide-vscode-panel-border/50 border-t border-vscode-panel-border/50">
					{queue.map((message, index) => {
						const editState = getEditState(message)

						return (
							<div key={message.id} className="group px-3 py-2">
								{editState.isEditing ? (
									<textarea
										ref={(textarea) => {
											if (textarea) {
												textarea.setSelectionRange(textarea.value.length, textarea.value.length)
											}
										}}
										value={editState.value}
										onChange={(e) => handleChange(message, editState, e)}
										onBlur={() => handleSaveEdit(index, message, editState)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !e.shiftKey) {
												e.preventDefault()
												handleSaveEdit(index, message, editState)
											}
											if (e.key === "Escape") {
												setEditState(
													message,
													false,
													message.text,
													normalizeSegments(message.text, message.segments),
												)
											}
										}}
										className="w-full bg-vscode-input-background text-vscode-input-foreground border border-vscode-input-border rounded-md px-2.5 py-1.5 text-xs resize-none focus:outline-0 focus:ring-1 focus:ring-vscode-focusBorder"
										placeholder={t("chat:editMessage.placeholder")}
										autoFocus
										rows={Math.min(Math.max(editState.value.split("\n").length, 2), 8)}
									/>
								) : (
									<div className="flex flex-col gap-1">
										<div className="flex items-start justify-between gap-2">
											<div
												onClick={() => startEditing(message)}
												className={cn(
													"min-w-0 flex-1 cursor-pointer rounded-md px-1.5 py-1 -mx-1.5 -my-1",
													"text-xs leading-relaxed text-vscode-foreground/90 whitespace-pre-wrap break-words line-clamp-3",
													"hover:bg-vscode-foreground/[0.04] transition-colors",
												)}
												title={t("chat:queuedMessages.clickToEdit")}>
												<Mention text={message.text} withShadow />
											</div>
											<div className="flex shrink-0 items-center gap-0.5 pt-0.5">
												{onMoveToInput && (
													<button
														type="button"
														aria-label={t("chat:queuedMessages.moveToInput", {
															defaultValue: "Move back to input",
														})}
														title={t("chat:queuedMessages.moveToInput", {
															defaultValue: "Move back to input",
														})}
														data-testid={`queued-move-to-input-${index}`}
														className={ACTION_ICON_BUTTON}
														onClick={(e) => {
															e.stopPropagation()
															onMoveToInput(index)
														}}>
														<ArrowDownToLine className="size-3.5" />
													</button>
												)}
												{onSendNow && (
													<button
														type="button"
														aria-label={t("chat:queuedMessages.sendNow")}
														title={t("chat:queuedMessages.sendNow")}
														data-testid={`queued-send-now-${index}`}
														className={ACTION_ICON_BUTTON}
														onClick={(e) => {
															e.stopPropagation()
															onSendNow(index)
														}}>
														<ArrowRight className="size-3.5" />
													</button>
												)}
												<button
													type="button"
													aria-label={t("chat:queuedMessages.edit")}
													title={t("chat:queuedMessages.edit")}
													data-testid={`queued-edit-${index}`}
													className={ACTION_ICON_BUTTON}
													onClick={(e) => {
														e.stopPropagation()
														startEditing(message)
													}}>
													<Pencil className="size-3.5" />
												</button>
												<button
													type="button"
													aria-label={t("chat:queuedMessages.delete")}
													title={t("chat:queuedMessages.delete")}
													data-testid={`queued-delete-${index}`}
													className={ACTION_ICON_BUTTON}
													onClick={(e) => {
														e.stopPropagation()
														onRemove(index)
													}}>
													<Trash2 className="size-3.5" />
												</button>
											</div>
										</div>
										{message.images && message.images.length > 0 && (
											<Thumbnails images={message.images} style={{ marginTop: "6px" }} />
										)}
									</div>
								)}
							</div>
						)
					})}
				</div>
			</CollapsibleContent>
		</Collapsible>
	)
}
