import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
	ArrowLeft,
	ArrowRight,
	Check,
	ChevronDown,
	ClipboardCopy,
	CornerDownLeft,
	HelpCircle,
	Timer,
	X,
} from "lucide-react"

import { Button, StandardTooltip } from "@/components/ui"

import { useAppTranslation } from "@src/i18n/TranslationContext"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { getSuggestionMode, hasUsableAnswer, type FollowUpStep, type SuggestionItem } from "@roo-code/types"
import { cn } from "@/lib/utils"

const DEFAULT_FOLLOWUP_TIMEOUT_MS = 60000
const COUNTDOWN_INTERVAL_MS = 1000
const RECOMMENDED_PREFIX = /^\((?:Recommended|Рекомендуется)\)\s*/i
const stripRecommendedPrefix = (answer?: string) => (answer ? answer.replace(RECOMMENDED_PREFIX, "") || answer : "")

interface StepAnswerState {
	selectedIndices: number[]
	customAnswer: string
}

const EMPTY_STEP_ANSWER: StepAnswerState = {
	selectedIndices: [],
	customAnswer: "",
}

interface FollowUpSuggestProps {
	question?: string
	questions?: FollowUpStep[]
	suggestions?: SuggestionItem[]
	onSuggestionClick?: (suggestion: SuggestionItem, event?: React.MouseEvent) => void
	ts: number
	onCancelAutoApproval?: () => void
	isAnswered?: boolean
	isFollowUpAutoApprovalPaused?: boolean
	/** Show an inline "Other..." answer row inside the card (enabled in ChatRow). */
	allowCustomInput?: boolean
	/** Allow toggling multiple options before submitting together. */
	multiSelect?: boolean
}

export const FollowUpSuggest = ({
	question,
	questions,
	suggestions = [],
	onSuggestionClick,
	ts = 1,
	onCancelAutoApproval,
	isAnswered = false,
	isFollowUpAutoApprovalPaused = false,
	allowCustomInput = false,
	multiSelect = false,
}: FollowUpSuggestProps) => {
	const { autoApprovalEnabled, alwaysAllowFollowupQuestions, followupAutoApproveTimeoutMs } = useExtensionState()
	const [countdown, setCountdown] = useState<number | null>(null)
	const [suggestionSelected, setSuggestionSelected] = useState(false)
	const [stepIndex, setStepIndex] = useState(0)
	const [isCollapsed, setIsCollapsed] = useState(false)
	const [answersByStep, setAnswersByStep] = useState<Record<number, StepAnswerState>>({})
	const customInputRef = useRef<HTMLInputElement>(null)
	const { t } = useAppTranslation()

	const normalizedSteps = useMemo<FollowUpStep[]>(() => {
		if (Array.isArray(questions) && questions.length > 0) {
			return questions.map((step) => ({
				question: step.question,
				multiSelect: Boolean(step.multiSelect),
				suggest: (step.suggest ?? []).filter((s) => hasUsableAnswer(s)),
			}))
		}

		return [
			{
				question: question ?? "",
				multiSelect,
				suggest: suggestions.filter((s) => hasUsableAnswer(s)),
			},
		]
	}, [multiSelect, question, questions, suggestions])

	const totalSteps = normalizedSteps.length
	const clampedStepIndex = Math.min(stepIndex, Math.max(0, totalSteps - 1))
	const currentStep = normalizedSteps[clampedStepIndex]
	const visibleSuggestions = useMemo(() => currentStep?.suggest ?? [], [currentStep])
	const isCurrentMultiSelect = Boolean(currentStep?.multiSelect)
	const currentAnswer = answersByStep[clampedStepIndex] ?? EMPTY_STEP_ANSWER
	const selectedIndices = currentAnswer.selectedIndices
	const customAnswer = currentAnswer.customAnswer
	const hasAnyUserDraft = useMemo(
		() =>
			Object.values(answersByStep).some(
				(entry) => entry.selectedIndices.length > 0 || entry.customAnswer.trim().length > 0,
			),
		[answersByStep],
	)

	useEffect(() => {
		setStepIndex(0)
		setIsCollapsed(false)
		setAnswersByStep({})
		setSuggestionSelected(false)
	}, [ts])

	// Start countdown timer when auto-approval is enabled for single-step follow-up questions
	useEffect(() => {
		if (
			totalSteps === 1 &&
			autoApprovalEnabled &&
			alwaysAllowFollowupQuestions &&
			visibleSuggestions.length > 0 &&
			!suggestionSelected &&
			!isAnswered &&
			!isFollowUpAutoApprovalPaused &&
			!hasAnyUserDraft
		) {
			const timeoutMs =
				typeof followupAutoApproveTimeoutMs === "number" && !isNaN(followupAutoApproveTimeoutMs)
					? followupAutoApproveTimeoutMs
					: DEFAULT_FOLLOWUP_TIMEOUT_MS

			setCountdown(Math.floor(timeoutMs / 1000))

			const intervalId = setInterval(() => {
				setCountdown((prevCountdown) => {
					if (prevCountdown === null || prevCountdown <= 1) {
						clearInterval(intervalId)
						return null
					}
					return prevCountdown - 1
				})
			}, COUNTDOWN_INTERVAL_MS)

			return () => {
				clearInterval(intervalId)
				onCancelAutoApproval?.()
			}
		} else {
			setCountdown(null)
		}
	}, [
		totalSteps,
		autoApprovalEnabled,
		alwaysAllowFollowupQuestions,
		visibleSuggestions,
		followupAutoApproveTimeoutMs,
		suggestionSelected,
		onCancelAutoApproval,
		isAnswered,
		isFollowUpAutoApprovalPaused,
		hasAnyUserDraft,
	])

	const buildWizardResponse = useCallback(
		(nextAnswers: Record<number, StepAnswerState>): SuggestionItem | null => {
			if (totalSteps === 1) {
				const state = nextAnswers[0] ?? EMPTY_STEP_ANSWER
				const picked = state.selectedIndices
					.slice()
					.sort((a, b) => a - b)
					.map((idx) => stripRecommendedPrefix(visibleSuggestions[idx]?.answer))
					.filter(Boolean)
				const custom = state.customAnswer.trim()
				if (custom) picked.push(custom)
				if (picked.length === 0) return null

				const firstMode =
					state.selectedIndices.length === 1
						? getSuggestionMode(visibleSuggestions[state.selectedIndices[0]]?.mode)
						: undefined

				return {
					answer: picked.join("; "),
					...(firstMode ? { mode: firstMode } : {}),
				}
			}

			const lines: string[] = []
			let singleMode: string | undefined

			normalizedSteps.forEach((step, idx) => {
				const state = nextAnswers[idx] ?? EMPTY_STEP_ANSWER
				const stepSuggestions = step.suggest ?? []
				const picked = state.selectedIndices
					.slice()
					.sort((a, b) => a - b)
					.map((optIdx) => stripRecommendedPrefix(stepSuggestions[optIdx]?.answer))
					.filter(Boolean)
				const custom = state.customAnswer.trim()
				if (custom) picked.push(custom)
				if (picked.length > 0) {
					lines.push(`${idx + 1}. ${step.question}: ${picked.join("; ")}`)
					if (state.selectedIndices.length === 1) {
						singleMode = singleMode ?? getSuggestionMode(stepSuggestions[state.selectedIndices[0]]?.mode)
					}
				}
			})

			if (lines.length === 0) return null
			return {
				answer: lines.join("\n"),
				...(lines.length === 1 && singleMode ? { mode: singleMode } : {}),
			}
		},
		[normalizedSteps, totalSteps, visibleSuggestions],
	)

	const commitFinalAnswer = useCallback(
		(payload: SuggestionItem, event?: React.MouseEvent) => {
			setSuggestionSelected(true)
			onCancelAutoApproval?.()
			onSuggestionClick?.(payload, event)
		},
		[onCancelAutoApproval, onSuggestionClick],
	)

	const handleSuggestionClick = useCallback(
		(suggestion: SuggestionItem, index: number, event: React.MouseEvent) => {
			// Shift+click always copies text into the composer input
			if (event.shiftKey) {
				onSuggestionClick?.(
					suggestion.answer !== undefined
						? { ...suggestion, answer: stripRecommendedPrefix(suggestion.answer) }
						: suggestion,
					event,
				)
				return
			}

			onCancelAutoApproval?.()

			if (isCurrentMultiSelect) {
				setAnswersByStep((prev) => {
					const current = prev[clampedStepIndex] ?? EMPTY_STEP_ANSWER
					const nextIndices = current.selectedIndices.includes(index)
						? current.selectedIndices.filter((item) => item !== index)
						: [...current.selectedIndices, index]
					return {
						...prev,
						[clampedStepIndex]: { ...current, selectedIndices: nextIndices },
					}
				})
				return
			}

			// Single-step single-select keeps instant click-to-submit behavior
			if (totalSteps === 1) {
				commitFinalAnswer(
					suggestion.answer !== undefined
						? { ...suggestion, answer: stripRecommendedPrefix(suggestion.answer) }
						: suggestion,
					event,
				)
				return
			}

			// Multi-step single-select records this step's answer and advances (or submits on final step)
			const nextAnswers: Record<number, StepAnswerState> = {
				...answersByStep,
				[clampedStepIndex]: {
					...currentAnswer,
					selectedIndices: [index],
				},
			}
			setAnswersByStep(nextAnswers)

			if (clampedStepIndex < totalSteps - 1) {
				setStepIndex(clampedStepIndex + 1)
				return
			}

			const payload = buildWizardResponse(nextAnswers)
			if (payload) {
				commitFinalAnswer(payload, event)
			}
		},
		[
			answersByStep,
			buildWizardResponse,
			clampedStepIndex,
			commitFinalAnswer,
			currentAnswer,
			isCurrentMultiSelect,
			onCancelAutoApproval,
			onSuggestionClick,
			totalSteps,
		],
	)

	const handleContinueOrSubmit = useCallback(
		(event?: React.MouseEvent) => {
			if (clampedStepIndex < totalSteps - 1) {
				setStepIndex(clampedStepIndex + 1)
				return
			}

			const payload = buildWizardResponse(answersByStep)
			if (payload) {
				commitFinalAnswer(payload, event)
			}
		},
		[answersByStep, buildWizardResponse, clampedStepIndex, commitFinalAnswer, totalSteps],
	)

	const handleSkipStep = useCallback(
		(event: React.MouseEvent) => {
			onCancelAutoApproval?.()
			if (clampedStepIndex < totalSteps - 1) {
				setStepIndex(clampedStepIndex + 1)
				return
			}

			const payload = totalSteps > 1 ? buildWizardResponse(answersByStep) : null
			if (payload) {
				commitFinalAnswer(payload, event)
				return
			}

			commitFinalAnswer({ answer: t("chat:followUpSuggest.skip") }, event)
		},
		[answersByStep, buildWizardResponse, clampedStepIndex, commitFinalAnswer, onCancelAutoApproval, t, totalSteps],
	)

	const handleDismissCard = useCallback(
		(event: React.MouseEvent) => {
			commitFinalAnswer({ answer: t("chat:followUpSuggest.skip") }, event)
		},
		[commitFinalAnswer, t],
	)

	// Don't render if there are no visible suggestions across any step or no click handler.
	const hasAnyVisibleSuggestions = normalizedSteps.some((step) => (step.suggest?.length ?? 0) > 0)
	if (!hasAnyVisibleSuggestions || !onSuggestionClick) {
		return null
	}

	const isLastStep = clampedStepIndex >= totalSteps - 1
	const hasCurrentStepInput = selectedIndices.length > 0 || customAnswer.trim().length > 0
	const showPrimaryAction =
		!isAnswered && (totalSteps > 1 || (isCurrentMultiSelect && hasCurrentStepInput) || Boolean(customAnswer.trim()))
	const showHeader = Boolean(currentStep?.question?.trim()) || totalSteps > 1
	const showFooter = !isCollapsed && !isAnswered && (allowCustomInput || showPrimaryAction || totalSteps > 1)

	return (
		<div className="mb-2 flex flex-col gap-2 rounded-2xl border border-vscode-panel-border/80 bg-vscode-foreground/[0.03] px-3.5 py-3">
			{showHeader && (
				<div className="flex items-start justify-between gap-2">
					<div className="flex min-w-0 flex-1 items-start gap-2.5">
						<div className="relative mt-0.5 shrink-0 text-vscode-descriptionForeground">
							<HelpCircle className="size-4" />
							{!isAnswered && (
								<span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-vscode-textLink-foreground" />
							)}
						</div>
						<div className="flex min-w-0 flex-1 flex-col gap-1.5">
							{currentStep?.question && (
								<p className="m-0 text-[13px] leading-snug text-vscode-foreground whitespace-pre-wrap break-words">
									{currentStep.question}
								</p>
							)}
							{isCurrentMultiSelect && !isCollapsed && (
								<span className="inline-flex w-fit items-center rounded-md bg-vscode-foreground/[0.08] px-2 py-0.5 text-[11px] font-medium text-vscode-descriptionForeground">
									{t("chat:followUpSuggest.multiSelect")}
								</span>
							)}
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-1 text-vscode-descriptionForeground">
						{totalSteps > 1 && (
							<div className="mr-0.5 flex items-center gap-1">
								<button
									type="button"
									disabled={clampedStepIndex === 0}
									onClick={() => setStepIndex((idx) => Math.max(0, idx - 1))}
									aria-label={t("chat:followUpSuggest.prevQuestion")}
									className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.06] hover:text-vscode-foreground disabled:opacity-35 disabled:cursor-default cursor-pointer transition-colors">
									<ArrowLeft className="size-3.5" />
								</button>
								<span className="min-w-[26px] text-center text-xs tabular-nums text-vscode-descriptionForeground">
									{clampedStepIndex + 1}/{totalSteps}
								</span>
								<button
									type="button"
									disabled={clampedStepIndex >= totalSteps - 1}
									onClick={() => setStepIndex((idx) => Math.min(totalSteps - 1, idx + 1))}
									aria-label={t("chat:followUpSuggest.nextQuestion")}
									className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.06] hover:text-vscode-foreground disabled:opacity-35 disabled:cursor-default cursor-pointer transition-colors">
									<ArrowRight className="size-3.5" />
								</button>
							</div>
						)}
						<button
							type="button"
							onClick={() => setIsCollapsed((prev) => !prev)}
							aria-label={
								isCollapsed ? t("chat:followUpSuggest.expand") : t("chat:followUpSuggest.collapse")
							}
							className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.06] hover:text-vscode-foreground cursor-pointer transition-colors">
							<ChevronDown
								className={cn(
									"size-3.5 transition-transform duration-150",
									isCollapsed && "-rotate-90",
								)}
							/>
						</button>
						{!isAnswered && (
							<button
								type="button"
								onClick={handleDismissCard}
								aria-label={t("chat:followUpSuggest.close", "Close")}
								className="inline-flex size-6 items-center justify-center rounded-md border-0 bg-transparent text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.06] hover:text-vscode-foreground cursor-pointer transition-colors">
								<X className="size-3.5" />
							</button>
						)}
					</div>
				</div>
			)}

			{!isCollapsed && (
				<div className="flex flex-col gap-1">
					{visibleSuggestions.map((suggestion, index) => {
						const isFirstSuggestion = index === 0
						const suggestionMode = getSuggestionMode(suggestion.mode)
						const isRecommended = RECOMMENDED_PREFIX.test(suggestion.answer ?? "")
						const displayText = stripRecommendedPrefix(suggestion.answer)
						const isSelected = selectedIndices.includes(index)

						return (
							<div
								key={`${clampedStepIndex}-${suggestion.answer}-${ts}`}
								className="w-full relative group">
								<Button
									variant="ghost"
									className={cn(
										"h-auto w-full justify-start gap-2.5 rounded-xl border border-transparent px-2 py-1.5 pr-8 text-left whitespace-normal break-words transition-colors",
										"hover:bg-vscode-foreground/[0.06] hover:border-vscode-panel-border/40",
										isSelected &&
											"bg-vscode-foreground/[0.08] border-vscode-focusBorder/40 text-vscode-foreground",
										isFirstSuggestion &&
											countdown !== null &&
											!suggestionSelected &&
											!isAnswered &&
											"border-vscode-foreground/35 rounded-b-none -mb-px",
									)}
									onClick={(event) => handleSuggestionClick(suggestion, index, event)}
									aria-label={suggestion.answer}>
									<span
										className={cn(
											"inline-flex size-5 shrink-0 items-center justify-center rounded-md text-[11px] font-medium tabular-nums transition-colors",
											isSelected
												? "bg-vscode-button-background text-vscode-button-foreground"
												: "bg-vscode-foreground/[0.08] text-vscode-descriptionForeground",
										)}>
										{isSelected && isCurrentMultiSelect ? <Check className="size-3" /> : index + 1}
									</span>
									<span className="min-w-0 flex-1 text-[13px] leading-snug text-vscode-foreground/90">
										{displayText}
									</span>
									{isRecommended && (
										<span className="shrink-0 rounded bg-vscode-button-background/20 px-1.5 py-0.5 text-[10px] font-medium text-vscode-textLink-foreground">
											{t("chat:followUpSuggest.recommended")}
										</span>
									)}
									{suggestionMode && (
										<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-vscode-badge-background/60 px-1.5 py-0.5 text-[10px] text-vscode-badge-foreground">
											<span className="codicon codicon-arrow-right" style={{ fontSize: "8px" }} />
											{suggestionMode}
										</span>
									)}
								</Button>
								{isFirstSuggestion && countdown !== null && !suggestionSelected && !isAnswered && (
									<p className="m-0 rounded-b-xl border border-t-0 border-vscode-foreground/35 px-2.5 py-1.5 text-[11px] text-vscode-descriptionForeground">
										<Timer className="size-3 inline-block -mt-0.5 mr-1 animate-pulse" />
										{t("chat:followUpSuggest.timerPrefix", { seconds: countdown })}
									</p>
								)}
								<StandardTooltip content={t("chat:followUpSuggest.copyToInput")}>
									<div
										className="absolute right-2 top-1.5 cursor-pointer rounded bg-vscode-input-background/90 p-0.5 opacity-0 transition-opacity group-hover:opacity-100"
										onClick={(e) => {
											e.stopPropagation()
											setSuggestionSelected(true)
											onCancelAutoApproval?.()
											onSuggestionClick?.(suggestion, { ...e, shiftKey: true })
										}}>
										<ClipboardCopy className="size-3.5" />
									</div>
								</StandardTooltip>
							</div>
						)
					})}

					{allowCustomInput && !isAnswered && (
						<div
							onClick={() => customInputRef.current?.focus()}
							className={cn(
								"flex items-center gap-2.5 rounded-xl border border-transparent px-2 py-1.5 cursor-text transition-colors",
								"hover:bg-vscode-foreground/[0.04]",
								customAnswer.trim() && "bg-vscode-foreground/[0.07] border-vscode-focusBorder/40",
							)}>
							<span className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-vscode-foreground/[0.08] text-[11px] font-medium tabular-nums text-vscode-descriptionForeground">
								{visibleSuggestions.length + 1}
							</span>
							<input
								ref={customInputRef}
								type="text"
								value={customAnswer}
								onChange={(e) => {
									const nextVal = e.target.value
									if (nextVal && !suggestionSelected) {
										onCancelAutoApproval?.()
									}
									setAnswersByStep((prev) => ({
										...prev,
										[clampedStepIndex]: {
											...(prev[clampedStepIndex] ?? EMPTY_STEP_ANSWER),
											customAnswer: nextVal,
										},
									}))
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter" && customAnswer.trim()) {
										e.preventDefault()
										handleContinueOrSubmit()
									}
								}}
								placeholder={t("chat:followUpSuggest.otherRowPlaceholder")}
								className="h-6 min-w-0 flex-1 border-0 bg-transparent text-[13px] text-vscode-input-foreground placeholder:text-vscode-descriptionForeground/75 focus:outline-none"
							/>
						</div>
					)}
				</div>
			)}

			{showFooter && (
				<div className="flex items-center justify-end gap-2 pt-0.5">
					{!isAnswered && (
						<>
							<button
								type="button"
								onClick={handleSkipStep}
								className="inline-flex h-7 shrink-0 items-center rounded-lg border-0 bg-transparent px-2.5 text-xs font-medium text-vscode-descriptionForeground hover:bg-vscode-foreground/[0.06] hover:text-vscode-foreground cursor-pointer transition-colors">
								{t("chat:followUpSuggest.skip")}
							</button>
							{showPrimaryAction && (
								<button
									type="button"
									onClick={(e) => handleContinueOrSubmit(e)}
									disabled={isLastStep && totalSteps > 1 && !hasAnyUserDraft}
									className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border-0 bg-vscode-button-background px-3 text-xs font-medium text-vscode-button-foreground hover:bg-vscode-button-hoverBackground disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer transition-colors">
									{!isLastStep
										? t("chat:followUpSuggest.continue")
										: isCurrentMultiSelect && selectedIndices.length > 0 && totalSteps === 1
											? t("chat:followUpSuggest.submitSelected", {
													count: selectedIndices.length,
												})
											: t("chat:followUpSuggest.submit")}
									<CornerDownLeft className="size-3" />
								</button>
							)}
						</>
					)}
				</div>
			)}
		</div>
	)
}
