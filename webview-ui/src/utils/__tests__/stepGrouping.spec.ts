import { describe, expect, it } from "vitest"
import type { ClineMessage } from "@roo-code/types"

import {
	countMeaningfulSteps,
	groupChatSteps,
	inferLatestStepCategory,
	inferStepCategory,
	isSilentApiReqBookkeeping,
	isStepGroupItem,
	isTodoChecklistItem,
} from "../stepGrouping"

const msg = (overrides: Partial<ClineMessage>): ClineMessage => ({
	ts: 1000,
	type: "say",
	...overrides,
})

describe("stepGrouping", () => {
	it("groups consecutive completed service steps into a single step_group item", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "user_feedback", text: "Fix bug" }),
			msg({ ts: 2000, say: "api_req_started" }),
			msg({ ts: 3000, say: "reasoning", text: "Checking file" }),
			msg({
				ts: 6000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "readFile", path: "a.ts" }),
				isAnswered: true,
			}),
			msg({ ts: 9000, say: "text", text: "Found the issue." }),
		]

		const result = groupChatSteps(input, { isStreaming: false, hasPendingApproval: false })

		expect(result).toHaveLength(3)
		expect(isStepGroupItem(result[0])).toBe(false)
		expect(result[0]).toMatchObject({ ts: 1000 })
		expect(isStepGroupItem(result[1])).toBe(true)
		if (isStepGroupItem(result[1])) {
			expect(result[1]).toMatchObject({ kind: "step_group", ts: 2000, endTs: 6000, isActive: false })
			expect(result[1].messages).toHaveLength(3)
			expect(countMeaningfulSteps(result[1].messages)).toBe(2)
			expect(inferLatestStepCategory(result[1].messages)).toBe("readingFiles")
		}
		expect(isStepGroupItem(result[2])).toBe(false)
		expect(result[2]).toMatchObject({ ts: 9000 })
	})

	it("keeps a trailing pending ask visible outside any step group", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "reasoning", text: "Thinking" }),
			msg({
				ts: 2000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "readFile", path: "b.ts" }),
				isAnswered: true,
			}),
			msg({ ts: 3000, type: "ask", ask: "command", text: "pnpm test" }),
		]

		const result = groupChatSteps(input, { isStreaming: false, hasPendingApproval: true })

		expect(result).toHaveLength(2)
		expect(isStepGroupItem(result[0])).toBe(true)
		expect(isStepGroupItem(result[1])).toBe(false)
		expect(result[1]).toMatchObject({ ts: 3000 })
	})

	it("marks trailing step group active when streaming", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "reasoning", text: "Planning" }),
			msg({ ts: 4000, say: "command_output", text: "running...", partial: true }),
		]

		const result = groupChatSteps(input, { isStreaming: true, hasPendingApproval: false })

		expect(result).toHaveLength(1)
		expect(isStepGroupItem(result[0])).toBe(true)
		if (isStepGroupItem(result[0])) {
			expect(result[0]).toMatchObject({ kind: "step_group", isActive: true })
			expect(inferLatestStepCategory(result[0].messages)).toBe("runningCommand")
		}
	})

	it("does not wrap standalone presentPlan, renderWidget, or single non-grouped items", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "reasoning", text: "Solo" }),
			msg({
				ts: 2000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "presentPlan", plan: "# Plan" }),
				isAnswered: true,
			}),
		]

		const result = groupChatSteps(input, { isStreaming: false, hasPendingApproval: false })

		expect(result).toHaveLength(2)
		expect(result.every((item) => !isStepGroupItem(item))).toBe(true)
	})

	it("renders only the latest resolved updateTodoList per user turn inline in the chat stream", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "task", text: "Do work" }),
			msg({
				ts: 2000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "updateTodoList",
					todos: [{ id: "1", content: "Old step", status: "in_progress" }],
				}),
				isAnswered: true,
			}),
			msg({ ts: 3000, say: "reasoning", text: "Working before checklist update" }),
			msg({
				ts: 4000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "readFile", path: "a.ts" }),
				isAnswered: true,
			}),
			msg({
				ts: 5000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "updateTodoList",
					todos: [
						{ id: "1", content: "Old step", status: "completed" },
						{ id: "2", content: "Next step", status: "in_progress" },
					],
				}),
				isAnswered: true,
			}),
			msg({ ts: 6000, say: "reasoning", text: "After checklist" }),
			msg({ ts: 7000, say: "command_output", text: "running", partial: true }),
		]

		const result = groupChatSteps(input, { isStreaming: true, hasPendingApproval: false })

		expect(result).toHaveLength(4)
		expect(result[0]).toMatchObject({ ts: 1000 })
		expect(isStepGroupItem(result[1])).toBe(true)
		expect(isTodoChecklistItem(result[2])).toBe(true)
		if (isTodoChecklistItem(result[2])) {
			expect(result[2].ts).toBe(5000)
			expect(result[2].todos).toHaveLength(2)
		}
		expect(isStepGroupItem(result[3])).toBe(true)
		if (isStepGroupItem(result[3])) {
			expect(result[3].isActive).toBe(true)
		}
	})

	it("keeps separate inline todo checklists across separate user turns", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "task", text: "Turn 1" }),
			msg({
				ts: 2000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "updateTodoList",
					todos: [{ id: "1", content: "Done 1", status: "completed" }],
				}),
				isAnswered: true,
			}),
			msg({ ts: 3000, say: "user_feedback", text: "Follow up" }),
			msg({
				ts: 4000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "updateTodoList",
					todos: [{ id: "2", content: "Work 2", status: "in_progress" }],
				}),
				isAnswered: true,
			}),
		]

		const result = groupChatSteps(input, { isStreaming: false, hasPendingApproval: false })

		expect(result.filter(isTodoChecklistItem)).toHaveLength(2)
	})

	it("keeps one stable checklist identity per user turn while todos change", () => {
		const turnStart = msg({ ts: 1000, say: "task", text: "Go" })
		const todoAsk = (ts: number, status: string) =>
			msg({
				ts,
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "updateTodoList",
					todos: [{ id: "1", content: "Step", status }],
				}),
			})

		// First update, then the same turn continues and the agent replaces the list.
		const first = groupChatSteps([turnStart, todoAsk(2000, "in_progress")], {
			isStreaming: true,
			hasPendingApproval: false,
		})
		const second = groupChatSteps(
			[
				turnStart,
				todoAsk(2000, "in_progress"),
				msg({ ts: 3000, say: "reasoning", text: "Next" }),
				todoAsk(4000, "completed"),
			],
			{ isStreaming: true, hasPendingApproval: false },
		)

		const firstKey = first.find(isTodoChecklistItem)?.key
		const secondKey = second.find(isTodoChecklistItem)?.key

		expect(firstKey).toBe("todo-turn-1000")
		// Same turn, updated todos -> same identity, so the row is not remounted.
		expect(secondKey).toBe(firstKey)
		expect(second.find(isTodoChecklistItem)?.ts).toBe(4000)
	})

	it("suppresses a duplicated assistant text summary immediately before completion_result", () => {
		const summaryText =
			"Глянул PR #2974 — он открыт, 46 коммитов, 368 файлов, добавлен провайдер Command Code, общий кэш models.dev и терминальная песочница. Пользователь rrewll сообщил об ошибке Model Response Incomplete для deepseek-v4-pro."
		const rephrasedCompletion =
			"PR #2974 открыт, 46 коммитов, 368 файлов: новый провайдер Command Code, кэш models.dev, терминальная песочница. По последнему отзыву rrewll обнаружена ошибка Model Response Incomplete на deepseek-v4-pro."

		const result = groupChatSteps(
			[
				msg({ ts: 1000, say: "task", text: "Check PR #2974" }),
				msg({ ts: 2000, say: "text", text: summaryText }),
				msg({ ts: 3000, say: "completion_result", text: rephrasedCompletion }),
			],
			{ isStreaming: false, hasPendingApproval: false },
		)

		expect(result).toHaveLength(2)
		expect((result[0] as ClineMessage).say).toBe("task")
		expect((result[1] as ClineMessage).say).toBe("completion_result")
	})

	it("keeps short distinct intro text immediately before completion_result", () => {
		const result = groupChatSteps(
			[
				msg({ ts: 1000, say: "task", text: "Fix bug" }),
				msg({ ts: 2000, say: "text", text: "Проверил все тесты, ниже итоговый отчёт." }),
				msg({
					ts: 3000,
					say: "completion_result",
					text: "Исправил регрессию в обработчике запросов, добавил регрессионный тест и проверил сборку проекта без единой ошибки.",
				}),
			],
			{ isStreaming: false, hasPendingApproval: false },
		)

		expect(result).toHaveLength(3)
	})

	it("categorizes all tool types and keeps runSubagents and codebase_search_result inside step groups", () => {
		expect(inferStepCategory(msg({ type: "ask", ask: "use_mcp_server", text: "{}" }))).toBe("mcp")
		expect(
			inferStepCategory(msg({ say: "tool", text: JSON.stringify({ tool: "runSubagents", subagents: [] }) })),
		).toBe("delegating")
		expect(inferStepCategory(msg({ say: "codebase_search_result", text: "{}" }))).toBe("searchingCode")
		expect(
			inferStepCategory(msg({ type: "ask", ask: "tool", text: JSON.stringify({ tool: "insertContent" }) })),
		).toBe("editingFiles")
		expect(
			inferStepCategory(msg({ type: "ask", ask: "tool", text: JSON.stringify({ tool: "getDiagnostics" }) })),
		).toBe("readingFiles")
		expect(isSilentApiReqBookkeeping(msg({ say: "api_req_started", text: JSON.stringify({ cost: 0.01 }) }))).toBe(
			true,
		)
		expect(
			isSilentApiReqBookkeeping(
				msg({ say: "api_req_started", text: JSON.stringify({ streamingFailedMessage: "timeout" }) }),
			),
		).toBe(false)

		const grouped = groupChatSteps(
			[
				msg({ ts: 1000, say: "reasoning", text: "Checking" }),
				msg({ ts: 2000, say: "codebase_search_result", text: JSON.stringify({ content: { results: [] } }) }),
				msg({ ts: 3000, say: "tool", text: JSON.stringify({ tool: "runSubagents", subagents: [] }) }),
				msg({
					ts: 4000,
					type: "ask",
					ask: "tool",
					text: JSON.stringify({ tool: "editedExistingFile", path: "a.ts" }),
					isAnswered: true,
				}),
			],
			{ isStreaming: false, hasPendingApproval: false },
		)

		expect(grouped).toHaveLength(1)
		expect(isStepGroupItem(grouped[0])).toBe(true)
	})

	it("drops standalone silent api_req_started rows when not actively streaming", () => {
		const result = groupChatSteps(
			[
				msg({ ts: 1000, say: "task", text: "Hello" }),
				msg({ ts: 2000, say: "api_req_started", text: JSON.stringify({ cost: 0.005 }) }),
				msg({ ts: 3000, say: "text", text: "Done." }),
			],
			{ isStreaming: false, hasPendingApproval: false },
		)
		expect(result.map((item) => ("kind" in item ? item.kind : item.say))).toEqual(["task", "text"])
	})

	it("wraps even a single command or file-edit step in StepGroupItem immediately", () => {
		const singleCmd = groupChatSteps(
			[
				msg({ ts: 1000, say: "task", text: "Run checks" }),
				msg({ ts: 2000, type: "ask", ask: "command", text: "pnpm test", partial: true }),
			],
			{ isStreaming: true, hasPendingApproval: false },
		)
		expect(singleCmd).toHaveLength(2)
		expect(isStepGroupItem(singleCmd[1])).toBe(true)
		if (isStepGroupItem(singleCmd[1])) {
			expect(singleCmd[1].isActive).toBe(true)
			expect(inferLatestStepCategory(singleCmd[1].messages)).toBe("runningCommand")
		}

		const singleEdit = groupChatSteps(
			[
				msg({ ts: 1000, say: "text", text: "Updating..." }),
				msg({
					ts: 2000,
					type: "ask",
					ask: "tool",
					text: JSON.stringify({ tool: "editedExistingFile", path: "src/app.ts" }),
					isAnswered: true,
				}),
			],
			{ isStreaming: false, hasPendingApproval: false },
		)
		expect(singleEdit).toHaveLength(2)
		expect(isStepGroupItem(singleEdit[1])).toBe(true)
	})

	it("hides answered runSubagents ask card once live say runSubagents status appears", () => {
		const input: ClineMessage[] = [
			msg({ ts: 1000, say: "task", text: "Check UI" }),
			msg({
				ts: 2000,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "runSubagents",
					subagents: [{ id: "1", role: "Reviewer", status: "queued", turns: 0, maxTurns: 4 }],
				}),
				isAnswered: true,
			}),
			msg({
				ts: 3000,
				type: "say",
				say: "tool",
				text: JSON.stringify({
					tool: "runSubagents",
					subagents: [{ id: "1", role: "Reviewer", status: "running", turns: 2, maxTurns: 4 }],
				}),
				partial: true,
			}),
		]

		const result = groupChatSteps(input, { isStreaming: true, hasPendingApproval: false })
		expect(result).toHaveLength(2)
		expect(isStepGroupItem(result[1])).toBe(true)
		if (isStepGroupItem(result[1])) {
			expect(result[1].messages).toHaveLength(1)
			expect(result[1].messages[0].ts).toBe(3000)
		}
	})
})
