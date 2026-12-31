import { MessageManager } from "./index"
import { Task } from "../task/Task"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readTaskMessages, saveTaskMessages } from "../task-persistence/taskMessages"
import { readApiMessages, saveApiMessages } from "../task-persistence/apiMessages"
import * as condenseModule from "../condense"

describe("MessageManager", () => {
	let mockTask: any
	let manager: MessageManager
	let cleanupAfterTruncationSpy: any

	beforeEach(() => {
		mockTask = {
			clineMessages: [],
			apiConversationHistory: [],
			overwriteClineMessages: vi.fn(),
			overwriteApiConversationHistory: vi.fn(),
		}
		manager = new MessageManager(mockTask)

		// Mock cleanupAfterTruncation to track calls and return input by default
		cleanupAfterTruncationSpy = vi.spyOn(condenseModule, "cleanupAfterTruncation")
		cleanupAfterTruncationSpy.mockImplementation((messages: any[]) => {
			return messages
		})
	})

	afterEach(() => {
		cleanupAfterTruncationSpy.mockRestore()
	})

	describe("Basic rewind operations", () => {
		it.each([false, true])(
			"keeps the earlier API turn on a timestamp collision (shared ID=%s)",
			async (sharedId) => {
				const earlierUi = { ts: 300, type: "say", say: "user_feedback", messageId: "earlier-ui" }
				const targetUi = {
					ts: 300,
					type: "say",
					say: "user_feedback",
					messageId: "target-ui",
					text: "target prompt",
				}
				const earlierApi = { ts: 300, role: "user", content: "earlier prompt", messageId: "earlier-api" }
				const targetApi = {
					ts: 300,
					role: "user",
					content: "target prompt",
					messageId: sharedId ? "target-ui" : "target-api",
				}
				mockTask.clineMessages = [earlierUi, targetUi]
				mockTask.apiConversationHistory = [
					earlierApi,
					targetApi,
					{ ts: 301, role: "assistant", content: "response" },
				]

				await manager.rewindToIndex(1, { apiCutoffTs: 300, apiCutoffMessageId: "target-ui", skipCleanup: true })

				expect(mockTask.overwriteClineMessages).toHaveBeenCalledExactlyOnceWith([earlierUi])
				expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([earlierApi])
			},
		)
		it("does not use a coincidentally equal legacy ID on an unrelated API turn", async () => {
			const id = "legacy:300:1"
			const first = {
				ts: 300,
				type: "say",
				say: "user_feedback",
				text: "earlier prompt",
				messageId: "legacy:300:0",
			}
			mockTask.clineMessages = [first, { ...first, text: "selected prompt", messageId: id }]
			const previous = { role: "user", ts: 300, content: "earlier prompt" }
			const answer = { role: "assistant", ts: 300, content: "unrelated answer", messageId: id }
			mockTask.apiConversationHistory = [previous, answer, { role: "user", ts: 301, content: "selected prompt" }]
			await manager.rewindToIndex(1, { apiCutoffMessageId: id, skipCleanup: true })
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([previous, answer])
		})
		it.each([false, true])(
			"repairs an abandoned chat save without replacing later rows (successor=%s)",
			async (successor) => {
				const dir = await mkdtemp(join(tmpdir(), "rewind-cas-"))
				try {
					const owner = { taskId: "rewind", globalStoragePath: dir }
					const original = [
						{ ts: 100, type: "say", say: "text", text: "prior", messageId: "prior" },
						{ ts: 300, type: "say", say: "user_feedback", messageId: "selected", text: "remove" },
					] as const
					const api = [{ ts: 300, role: "user", messageId: "selected", content: "remove" }] as const
					Object.assign(mockTask, owner, {
						clineMessages: [...original],
						apiConversationHistory: [...api],
						restoreAbandonedRewind: Task.prototype.restoreAbandonedRewind,
					})
					await saveTaskMessages({ ...owner, messages: [...original] })
					await saveApiMessages({ ...owner, messages: [...api] })
					let release!: () => void
					const gate = new Promise<void>((resolve) => {
						release = resolve
					})
					let notify!: () => void
					const started = new Promise<void>((resolve) => {
						notify = resolve
					})
					mockTask.overwriteClineMessages.mockImplementationOnce(
						async (rows: typeof mockTask.clineMessages) => {
							mockTask.clineMessages = rows
							notify()
							await gate
							await saveTaskMessages({ ...owner, messages: rows })
							if (successor)
								await saveTaskMessages({ ...owner, messages: [{ ...original[0], text: "new owner" }] })
							return true
						},
					)
					const rewind = manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true })
					await started
					mockTask.abandoned = true
					release()
					await expect(rewind).rejects.toThrow("Conversation changed")
					expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
					expect(await readTaskMessages(owner)).toEqual(
						successor ? [{ ...original[0], text: "new owner" }] : original,
					)
					expect(await readApiMessages(owner)).toEqual(api)
				} finally {
					await rm(dir, { recursive: true, force: true })
				}
			},
		)
		it.each(["chat", "api", "rollback", "replaced"] as const)(
			"protects history and artifacts on %s failure",
			async (failure) => {
				const rows = [{ ts: 300, type: "say", say: "user_feedback", messageId: "selected", text: "remove" }]
				const api = [{ ts: 300, role: "user", messageId: "selected", content: "remove" }]
				mockTask.clineMessages = rows
				mockTask.apiConversationHistory = api
				const cleanup = vi.fn(() => Promise.resolve())
				manager["cleanupOrphanedArtifacts"] = cleanup
				const newer = [...rows, { ...rows[0], ts: 400 }]
				mockTask.overwriteClineMessages.mockImplementation(async (next: typeof rows) => {
					mockTask.clineMessages = next
					return next === rows ? failure !== "rollback" : failure !== "chat"
				})
				mockTask.overwriteApiConversationHistory.mockImplementation(async (next: typeof api) => {
					mockTask.apiConversationHistory = next
					if (failure === "replaced") mockTask.clineMessages = newer
					return false
				})
				await expect(manager.rewindToIndex(0, { apiCutoffMessageId: "selected" })).rejects.toThrow(
					failure === "rollback" ? "could not be restored" : "Failed to save rewound",
				)
				expect(cleanup).not.toHaveBeenCalled()
				expect(mockTask.clineMessages).toBe(failure === "replaced" ? newer : rows)
				expect(mockTask.apiConversationHistory).toBe(api)
				if (failure === "chat") expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
				if (failure === "rollback" || failure === "api")
					expect(mockTask.overwriteClineMessages).toHaveBeenLastCalledWith(rows)
				if (failure === "replaced") expect(mockTask.overwriteClineMessages).toHaveBeenCalledOnce()
			},
		)

		it.each(["chat", "api"] as const)(
			"does not overwrite an append while %s persistence is stalled",
			async (pending) => {
				mockTask.clineMessages = [
					{ ts: 300, type: "say", say: "user_feedback", messageId: "selected", text: "remove" },
				]
				mockTask.apiConversationHistory = [{ ts: 300, role: "user", messageId: "selected", content: "remove" }]

				let started!: () => void
				const waiting = new Promise<void>((resolve) => {
					started = resolve
				})
				let finish!: (saved: boolean) => void
				const write = new Promise<boolean>((resolve) => {
					finish = resolve
				})
				mockTask.overwriteClineMessages.mockImplementationOnce((rows: typeof mockTask.clineMessages) => {
					mockTask.clineMessages = rows
					if (pending === "chat") {
						started()
						return write
					}
					return Promise.resolve(true)
				})
				mockTask.overwriteApiConversationHistory.mockImplementationOnce(
					(messages: typeof mockTask.apiConversationHistory) => {
						mockTask.apiConversationHistory = messages
						started()
						return write
					},
				)
				const rewind = manager.rewindToIndex(0, { apiCutoffMessageId: "selected", skipCleanup: true })
				await waiting
				const row = { ts: 400, type: "say", say: "text", text: "later" }
				const turn = { ts: 400, role: "assistant", content: "later" }
				mockTask.clineMessages.push(row)
				if (pending === "api") mockTask.apiConversationHistory.push(turn)
				finish(pending === "chat")
				await expect(rewind).rejects.toThrow(
					pending === "chat" ? "Conversation changed" : "Failed to save rewound API history",
				)
				expect(mockTask.clineMessages).toEqual([row])
				expect(mockTask.apiConversationHistory).toEqual(
					pending === "chat" ? [{ ts: 300, role: "user", messageId: "selected", content: "remove" }] : [turn],
				)
				expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledTimes(pending === "chat" ? 0 : 1)
				expect(mockTask.overwriteClineMessages).toHaveBeenCalledOnce()
			},
		)

		it("propagates API history write failure instead of reporting a completed rewind", async () => {
			mockTask.clineMessages = [
				{ ts: 300, type: "say", say: "user_feedback", messageId: "selected", text: "remove" },
			]
			mockTask.apiConversationHistory = [{ ts: 300, role: "user", messageId: "selected", content: "remove" }]
			mockTask.overwriteApiConversationHistory.mockResolvedValueOnce(false)
			await expect(
				manager.rewindToIndex(0, { apiCutoffMessageId: "selected", skipCleanup: true }),
			).rejects.toThrow("Failed to save rewound API history")
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([])
		})
		it("does not use the sole API match of a later identical prompt at the same timestamp", async () => {
			const selected = { type: "say", say: "user_feedback", ts: 100, messageId: "picked", text: "yes" }
			mockTask.clineMessages = [selected, { ...selected, messageId: "later" }]
			mockTask.apiConversationHistory = [
				{ role: "assistant", ts: 100, content: "before later prompt" },
				{ role: "user", ts: 101, content: "yes" },
			]
			await expect(manager.rewindToIndex(0, { apiCutoffMessageId: "picked", skipCleanup: true })).rejects.toThrow(
				"Cannot identify",
			)
			expect(mockTask.overwriteClineMessages).not.toHaveBeenCalled()
			expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
		})
		it("keeps earlier turns when a legacy prompt was written to API history later", async () => {
			const earlierUi = {
				ts: 300,
				type: "say",
				say: "user_feedback",
				messageId: "earlier-ui",
				text: "earlier prompt",
			}
			const selectedUi = { ...earlierUi, messageId: "selected-ui", text: "selected prompt" }
			const earlierApi = { ts: 300, role: "user", content: "earlier prompt", messageId: "earlier-api" }
			const toolResult = { ts: 300, role: "user", content: [{ type: "tool_result", tool_use_id: "result" }] }
			const selectedApi = {
				ts: 301,
				role: "user",
				messageId: "selected-api",
				content: [{ type: "text", text: "<user_message>\nselected prompt\n</user_message>" }],
			}
			mockTask.clineMessages = [earlierUi, selectedUi]
			mockTask.apiConversationHistory = [earlierApi, toolResult, selectedApi, { ts: 302, role: "assistant" }]

			await manager.rewindToIndex(1, { apiCutoffMessageId: "selected-ui", skipCleanup: true })

			expect(mockTask.overwriteClineMessages).toHaveBeenCalledExactlyOnceWith([earlierUi])
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([earlierApi, toolResult])
		})

		it.each([
			{ precedingTs: 300, selectedText: "unknown" },
			{ precedingTs: 299, selectedText: "unknown" },
			{ precedingTs: 300, selectedText: "first" },
		])(
			"leaves both histories intact when legacy timestamp alignment is ambiguous (%j)",
			async ({ precedingTs, selectedText }) => {
				mockTask.clineMessages = [
					{ ts: precedingTs, type: "say", say: "user_feedback", messageId: "earlier", text: "first" },
					{ ts: 300, type: "say", say: "user_feedback", messageId: "selected", text: selectedText },
				]
				mockTask.apiConversationHistory = [{ ts: 300, role: "user", messageId: "api-first", content: "first" }]

				await expect(
					manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true }),
				).rejects.toThrow("Cannot identify the selected prompt")
				expect(mockTask.overwriteClineMessages).not.toHaveBeenCalled()
				expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
			},
		)

		it("uses the timestamp cutoff when no legacy API message matches an unambiguous prompt", async () => {
			const earlierUi = { ts: 100, type: "say", say: "user_feedback", messageId: "earlier", text: "first" }
			const selectedUi = { ...earlierUi, ts: 200, messageId: "selected", text: "prompt not in API history" }
			const earlierApi = { ts: 110, role: "user", content: "first" }
			const laterApi = { ts: 200, role: "user", content: "unrelated tool result" }
			mockTask.clineMessages = [earlierUi, selectedUi]
			mockTask.apiConversationHistory = [earlierApi, laterApi]

			await manager.rewindToIndex(1, { apiCutoffTs: 200, apiCutoffMessageId: "selected", skipCleanup: true })

			expect(mockTask.overwriteClineMessages).toHaveBeenCalledExactlyOnceWith([earlierUi])
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([earlierApi])
		})

		it.each(
			[true, false].flatMap((skipCleanup) => [true, false].map((withImages) => ({ skipCleanup, withImages }))),
		)(
			"keeps the prior paired follow-up answer (skipCleanup=$skipCleanup, withImages=$withImages)",
			async ({ skipCleanup, withImages }) => {
				const row = { ts: 100, type: "say", say: "user_feedback", messageId: "one", text: "yes" }
				const answer = (ts: number) => ({
					role: "user",
					ts,
					content: [
						{
							type: "tool_result",
							tool_use_id: String(ts),
							content: withImages
								? [
										{ type: "text", text: "<user_message>\nyes\n</user_message>" },
										{
											type: "image",
											source: { type: "base64", media_type: "image/png", data: "AA==" },
										},
									]
								: "<user_message>\nyes\n</user_message>",
						},
						{ type: "text", text: "<user_message>\nyes\n</user_message>" },
					],
				})
				const previous = answer(110)
				const question = { ts: 150, role: "assistant", content: "Check the next item?" }
				mockTask.clineMessages = [row, { ...row, ts: 200, messageId: "two" }]
				mockTask.apiConversationHistory = [previous, question, answer(210)]
				await manager.rewindToIndex(1, { apiCutoffTs: 200, apiCutoffMessageId: "two", skipCleanup })
				expect(mockTask.overwriteClineMessages).toHaveBeenCalledExactlyOnceWith([row])
				expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([previous, question])
			},
		)

		it("rejects another matching prompt combined with a follow-up answer", async () => {
			const row = { ts: 100, type: "say", say: "user_feedback", messageId: "one", text: "yes" }
			mockTask.clineMessages = [row, { ...row, ts: 200, messageId: "two" }]
			const answer = { type: "text", text: "<user_message>\nyes\n</user_message>" }
			mockTask.apiConversationHistory = [
				{
					role: "user",
					ts: 210,
					content: [answer, { type: "tool_result", tool_use_id: "q", content: answer.text }, answer],
				},
			]
			await expect(manager.rewindToIndex(1, { apiCutoffTs: 200, apiCutoffMessageId: "two" })).rejects.toThrow(
				"Cannot identify",
			)
			expect(mockTask.overwriteClineMessages).not.toHaveBeenCalled()
			expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
		})

		it("keeps an earlier, separately saved turn with the same prompt text", async () => {
			const earlierUi = { ts: 100, type: "say", say: "user_feedback", messageId: "earlier", text: "continue" }
			const selectedUi = { ...earlierUi, ts: 200, messageId: "selected" }
			const earlierApi = { ts: 101, role: "user", content: "continue" }
			const assistant = { ts: 110, role: "assistant", content: "working" }
			const selectedApi = { ...earlierApi, ts: 201 }
			mockTask.clineMessages = [earlierUi, selectedUi]
			mockTask.apiConversationHistory = [earlierApi, assistant, selectedApi]

			await manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true })

			expect(mockTask.overwriteClineMessages).toHaveBeenCalledExactlyOnceWith([earlierUi])
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([earlierApi, assistant])
		})

		it.each([
			{ status: "approved", output: "\nTool output" },
			{ status: "approved", output: "\n\nTool output" },
			{ status: "approved", output: "\r\nTool output" },
			{ status: "denied", output: "" },
		])(
			"recognizes earlier $status feedback when the next prompt repeats it (suffix: $output)",
			async ({ status, output }) => {
				const earlier = { ts: 100, type: "say", say: "user_feedback", messageId: "earlier", text: "yes" }
				const selected = { ...earlier, ts: 200, messageId: "selected" }
				const earlierApi = {
					ts: 110,
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "approval",
							content: JSON.stringify({ status, feedback: "yes" }) + output,
						},
					],
				}
				const assistant = { ts: 120, role: "assistant", content: "Proceed?" }
				mockTask.clineMessages = [earlier, selected]
				mockTask.apiConversationHistory = [earlierApi, assistant, { ts: 205, role: "user", content: "yes" }]
				await manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true })
				expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([
					earlierApi,
					assistant,
				])
			},
		)

		it.each([
			[
				{ ts: 201, content: "selected" },
				{ ts: 202, content: "selected" },
			],
			[
				{ ts: 200, content: "tool one" },
				{ ts: 200, content: "tool two" },
			],
		])("refuses ambiguous candidates before touching either history %#", async (first, second) => {
			mockTask.clineMessages = [
				{ ts: 101, type: "say", say: "user_feedback", messageId: "earlier", text: "earlier" },
				{ ts: 200, type: "say", say: "user_feedback", messageId: "selected", text: "selected" },
			]
			mockTask.apiConversationHistory = [
				{ role: "user", ...first },
				{ role: "user", ...second },
			]
			await expect(manager.rewindToIndex(1, { apiCutoffMessageId: "selected" })).rejects.toThrow(
				"Cannot identify the selected prompt",
			)
			expect(mockTask.overwriteClineMessages).not.toHaveBeenCalled()
			expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
		})

		it.each([
			'{"status":"approved","feedback":"different"}',
			'{"status":"waiting","feedback":"selected"}',
			"{non-JSON feedback for selected",
		])("preserves a tool result with a non-matching feedback envelope (%s)", async (content) => {
			const retained = {
				ts: 205,
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "prior", content }],
			}
			mockTask.clineMessages = [
				{ ts: 100, type: "say", say: "user_feedback", messageId: "earlier", text: "earlier" },
				{ ts: 200, type: "say", say: "user_feedback", messageId: "selected", text: "selected" },
			]
			mockTask.apiConversationHistory = [retained, { ts: 210, role: "user", content: "selected" }]
			await manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true })
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([retained])
		})

		it("matches wrapped feedback in a tool result and stops at the next prompt boundary", async () => {
			const retained = {
				ts: 200,
				role: "user",
				content: [{ type: "tool_result", tool_use_id: "prior", content: "unrelated output" }],
			}
			const wrapped = "<user_message>\nselected\n</user_message>"
			mockTask.clineMessages = [
				{ ts: 101, type: "say", say: "user_feedback", messageId: "earlier", text: "earlier" },
				{ ts: 200, type: "say", say: "user_feedback", messageId: "selected", text: "selected" },
				{ ts: 220, type: "say", say: "user_feedback", messageId: "next", text: "next" },
			]
			mockTask.apiConversationHistory = [
				retained,
				{
					ts: 210,
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "feedback",
							content: [{ type: "text", text: "Tool output\n" + wrapped }],
						},
					],
				},
				{ ts: 230, role: "user", content: wrapped },
			]
			await manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true })
			expect(mockTask.overwriteApiConversationHistory).toHaveBeenCalledExactlyOnceWith([retained])
		})

		it("does not discard a combined API turn that also contains an earlier prompt", async () => {
			mockTask.clineMessages = [
				{ ts: 299, type: "say", say: "user_feedback", messageId: "earlier", text: "first" },
				{ ts: 300, type: "say", say: "user_feedback", messageId: "selected", text: "second" },
			]
			mockTask.apiConversationHistory = [
				{
					ts: 301,
					role: "user",
					content: [
						{ type: "text", text: "<user_message>\nfirst\n</user_message>" },
						{ type: "text", text: "<user_message>\nsecond\n</user_message>" },
					],
				},
			]
			await expect(
				manager.rewindToIndex(1, { apiCutoffMessageId: "selected", skipCleanup: true }),
			).rejects.toThrow("Cannot identify the selected prompt")
			expect(mockTask.overwriteClineMessages).not.toHaveBeenCalled()
			expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
		})

		it("should remove messages at and after the target timestamp", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "user", text: "Second" },
				{ ts: 400, say: "assistant", text: "Response 2" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 200, role: "assistant", content: [{ type: "text", text: "Response" }] },
				{ ts: 300, role: "user", content: [{ type: "text", text: "Second" }] },
				{ ts: 400, role: "assistant", content: [{ type: "text", text: "Response 2" }] },
			]

			await manager.rewindToTimestamp(300)

			// Should keep messages before ts=300
			expect(mockTask.overwriteClineMessages).toHaveBeenCalledWith([
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
			])

			// Should keep API messages before ts=300
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(2)
			expect(apiCall[0].ts).toBe(100)
			expect(apiCall[1].ts).toBe(200)
		})

		it("should keep target message when includeTargetMessage is true", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "user", text: "Second" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 200, role: "assistant", content: [{ type: "text", text: "Response" }] },
				{ ts: 300, role: "user", content: [{ type: "text", text: "Second" }] },
			]

			await manager.rewindToTimestamp(300, { includeTargetMessage: true })

			// Should keep messages up to and including ts=300 in clineMessages
			expect(mockTask.overwriteClineMessages).toHaveBeenCalledWith([
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "user", text: "Second" },
			])

			// API history uses ts < cutoffTs, so excludes the message at ts=300
			// This is correct for edit scenarios - keep UI message but truncate API before it
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(2)
			expect(apiCall[0].ts).toBe(100)
			expect(apiCall[1].ts).toBe(200)
		})

		it("should throw error when timestamp not found", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
			]

			await expect(manager.rewindToTimestamp(999)).rejects.toThrow(
				"Message with timestamp 999 not found in clineMessages",
			)
		})

		it("should remove messages at and after the target index", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "user", text: "Second" },
				{ ts: 400, say: "assistant", text: "Response 2" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 200, role: "assistant", content: [{ type: "text", text: "Response" }] },
				{ ts: 300, role: "user", content: [{ type: "text", text: "Second" }] },
				{ ts: 400, role: "assistant", content: [{ type: "text", text: "Response 2" }] },
			]

			await manager.rewindToIndex(2)

			// Should keep messages [0, 2) - index 0 and 1
			expect(mockTask.overwriteClineMessages).toHaveBeenCalledWith([
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
			])

			// Should keep API messages before ts=300
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(2)
		})
	})

	describe("Condense handling", () => {
		it("should preserve Summary when condense_context is preserved", async () => {
			const condenseId = "summary-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
				{ ts: 400, say: "user", text: "After condense" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 200,
					role: "assistant",
					content: [{ type: "text", text: "Response" }],
					condenseParent: condenseId,
				},
				{
					ts: 299,
					role: "user",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
				{ ts: 400, role: "user", content: [{ type: "text", text: "After condense" }] },
			]

			// Rewind to ts=400, which preserves condense_context at ts=300
			await manager.rewindToTimestamp(400)

			// Summary should still exist
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasSummary = apiCall.some((m: any) => m.isSummary && m.condenseId === condenseId)
			expect(hasSummary).toBe(true)
		})

		it("should remove Summary when condense_context is removed", async () => {
			const condenseId = "summary-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "user", text: "Second" },
				{ ts: 400, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
				{ ts: 500, say: "user", text: "Third" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 200,
					role: "assistant",
					content: [{ type: "text", text: "Response" }],
					condenseParent: condenseId,
				},
				{
					ts: 299,
					role: "user",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
				{ ts: 300, role: "user", content: [{ type: "text", text: "Second" }] },
				{ ts: 500, role: "user", content: [{ type: "text", text: "Third" }] },
			]

			// Rewind to ts=300, which removes condense_context at ts=400
			await manager.rewindToTimestamp(300)

			// Summary should be removed
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasSummary = apiCall.some((m: any) => m.isSummary)
			expect(hasSummary).toBe(false)
		})

		it.each([
			["carries the condenseId", "emergency-summary", false],
			["has no condenseId (pre-#1769 emergency event)", undefined, true],
		] as const)(
			"deleting an emergency condense row that %s removes its summary only via the id",
			async (_label, eventCondenseId, summarySurvives) => {
				const condenseId = "emergency-summary"
				// The summary sits just after the last pre-condense message (ts 301), while the
				// condense row is emitted later (ts 400); deleting that row cuts after the summary,
				// so only the id-based cleanup can remove it.
				mockTask.clineMessages = [
					{ ts: 100, say: "user", text: "First" },
					{ ts: 300, say: "assistant", text: "Response" },
					{
						ts: 400,
						say: "condense_context",
						contextCondense: { condenseId: eventCondenseId, summary: "Summary" },
					},
				]
				mockTask.apiConversationHistory = [
					{ ts: 100, role: "user", content: [{ type: "text", text: "First" }], condenseParent: condenseId },
					{
						ts: 300,
						role: "assistant",
						content: [{ type: "text", text: "Response" }],
						condenseParent: condenseId,
					},
					{
						ts: 301,
						role: "user",
						content: [{ type: "text", text: "Summary" }],
						isSummary: true,
						condenseId,
					},
				]

				await manager.rewindToTimestamp(400)

				const apiCall: Array<{ isSummary?: boolean; condenseId?: string }> =
					mockTask.overwriteApiConversationHistory.mock.calls[0]?.[0] ?? mockTask.apiConversationHistory
				expect(apiCall.some((m) => m.isSummary && m.condenseId === condenseId)).toBe(summarySurvives)
			},
		)

		it("should clear orphaned condenseParent tags via cleanup", async () => {
			const condenseId = "summary-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 150,
					role: "assistant",
					content: [{ type: "text", text: "Response" }],
					condenseParent: condenseId,
				},
				{
					ts: 199,
					role: "user",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
			]

			// Rewind to ts=100, which removes condense_context
			await manager.rewindToTimestamp(100)

			// cleanupAfterTruncation should be called to remove orphaned tags
			expect(cleanupAfterTruncationSpy).toHaveBeenCalled()
		})

		it("should handle multiple condense_context removals", async () => {
			const condenseId1 = "summary-1"
			const condenseId2 = "summary-2"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{
					ts: 200,
					say: "condense_context",
					contextCondense: { condenseId: condenseId1, summary: "Summary 1" },
				},
				{ ts: 300, say: "user", text: "Second" },
				{
					ts: 400,
					say: "condense_context",
					contextCondense: { condenseId: condenseId2, summary: "Summary 2" },
				},
				{ ts: 500, say: "user", text: "Third" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 199,
					role: "user",
					content: [{ type: "text", text: "Summary 1" }],
					isSummary: true,
					condenseId: condenseId1,
				},
				{ ts: 300, role: "user", content: [{ type: "text", text: "Second" }] },
				{
					ts: 399,
					role: "user",
					content: [{ type: "text", text: "Summary 2" }],
					isSummary: true,
					condenseId: condenseId2,
				},
				{ ts: 500, role: "user", content: [{ type: "text", text: "Third" }] },
			]

			// Rewind to ts=200, which removes both condense_context messages
			await manager.rewindToTimestamp(200)

			// Both summaries should be removed
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasSummary1 = apiCall.some((m: any) => m.condenseId === condenseId1)
			const hasSummary2 = apiCall.some((m: any) => m.condenseId === condenseId2)
			expect(hasSummary1).toBe(false)
			expect(hasSummary2).toBe(false)
		})
	})

	describe("Truncation handling", () => {
		it("should preserve truncation marker when sliding_window_truncation is preserved", async () => {
			const truncationId = "trunc-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "sliding_window_truncation", contextTruncation: { truncationId, reason: "window" } },
				{ ts: 300, say: "user", text: "After truncation" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }], truncationParent: truncationId },
				{
					ts: 199,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId,
				},
				{ ts: 300, role: "user", content: [{ type: "text", text: "After truncation" }] },
			]

			// Rewind to ts=300, which preserves sliding_window_truncation at ts=200
			await manager.rewindToTimestamp(300)

			// Truncation marker should still exist
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasMarker = apiCall.some((m: any) => m.isTruncationMarker && m.truncationId === truncationId)
			expect(hasMarker).toBe(true)
		})

		it("should remove truncation marker when sliding_window_truncation is removed", async () => {
			const truncationId = "trunc-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "user", text: "Second" },
				{ ts: 300, say: "sliding_window_truncation", contextTruncation: { truncationId, reason: "window" } },
				{ ts: 400, say: "user", text: "Third" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }], truncationParent: truncationId },
				{ ts: 200, role: "user", content: [{ type: "text", text: "Second" }] },
				{
					ts: 299,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId,
				},
				{ ts: 400, role: "user", content: [{ type: "text", text: "Third" }] },
			]

			// Rewind to ts=200, which removes sliding_window_truncation at ts=300
			await manager.rewindToTimestamp(200)

			// Truncation marker should be removed
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasMarker = apiCall.some((m: any) => m.isTruncationMarker)
			expect(hasMarker).toBe(false)
		})

		it("should clear orphaned truncationParent tags via cleanup", async () => {
			const truncationId = "trunc-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "sliding_window_truncation", contextTruncation: { truncationId, reason: "window" } },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }], truncationParent: truncationId },
				{
					ts: 199,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId,
				},
			]

			// Rewind to ts=100, which removes sliding_window_truncation
			await manager.rewindToTimestamp(100)

			// cleanupAfterTruncation should be called to remove orphaned tags
			expect(cleanupAfterTruncationSpy).toHaveBeenCalled()
		})

		it("should handle multiple truncation removals", async () => {
			const truncationId1 = "trunc-1"
			const truncationId2 = "trunc-2"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{
					ts: 200,
					say: "sliding_window_truncation",
					contextTruncation: { truncationId: truncationId1, reason: "window" },
				},
				{ ts: 300, say: "user", text: "Second" },
				{
					ts: 400,
					say: "sliding_window_truncation",
					contextTruncation: { truncationId: truncationId2, reason: "window" },
				},
				{ ts: 500, say: "user", text: "Third" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 199,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId: truncationId1,
				},
				{ ts: 300, role: "user", content: [{ type: "text", text: "Second" }] },
				{
					ts: 399,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId: truncationId2,
				},
				{ ts: 500, role: "user", content: [{ type: "text", text: "Third" }] },
			]

			// Rewind to ts=200, which removes both truncation messages
			await manager.rewindToTimestamp(200)

			// Both markers should be removed
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasMarker1 = apiCall.some((m: any) => m.truncationId === truncationId1)
			const hasMarker2 = apiCall.some((m: any) => m.truncationId === truncationId2)
			expect(hasMarker1).toBe(false)
			expect(hasMarker2).toBe(false)
		})
	})

	describe("Checkpoint scenarios", () => {
		it("should preserve Summary when checkpoint restore is BEFORE condense", async () => {
			const condenseId = "summary-abc"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "Task" },
				{ ts: 500, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
				{ ts: 600, say: "checkpoint_saved", text: "checkpoint-hash" },
				{ ts: 700, say: "user", text: "After checkpoint" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "Task" }] },
				{
					ts: 200,
					role: "assistant",
					content: [{ type: "text", text: "Response 1" }],
					condenseParent: condenseId,
				},
				{
					ts: 499,
					role: "user",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
				{ ts: 700, role: "user", content: [{ type: "text", text: "After checkpoint" }] },
			]

			// Restore checkpoint at ts=600 (like checkpoint restore does)
			await manager.rewindToTimestamp(600, { includeTargetMessage: true })

			// Since condense_context (ts=500) is BEFORE checkpoint, it should be preserved
			const clineCall = mockTask.overwriteClineMessages.mock.calls[0][0]
			const hasCondenseContext = clineCall.some((m: any) => m.say === "condense_context")
			expect(hasCondenseContext).toBe(true)

			// And the Summary should still exist
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasSummary = apiCall.some((m: any) => m.isSummary)
			expect(hasSummary).toBe(true)
		})

		it("should remove Summary when checkpoint restore is AFTER condense", async () => {
			const condenseId = "summary-xyz"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "Task" },
				{ ts: 200, say: "checkpoint_saved", text: "checkpoint-hash" },
				{ ts: 300, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
				{ ts: 400, say: "user", text: "After condense" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "Task" }] },
				{
					ts: 150,
					role: "assistant",
					content: [{ type: "text", text: "Response" }],
					condenseParent: condenseId,
				},
				{
					ts: 299,
					role: "assistant",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
				{ ts: 400, role: "user", content: [{ type: "text", text: "After condense" }] },
			]

			// Restore checkpoint at ts=200 (before the condense happened)
			await manager.rewindToTimestamp(200, { includeTargetMessage: true })

			// condense_context (ts=300) is AFTER checkpoint, so it should be removed
			const clineCall = mockTask.overwriteClineMessages.mock.calls[0][0]
			const hasCondenseContext = clineCall.some((m: any) => m.say === "condense_context")
			expect(hasCondenseContext).toBe(false)

			// And the Summary should be removed too
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasSummary = apiCall.some((m: any) => m.isSummary)
			expect(hasSummary).toBe(false)
		})

		it("should preserve truncation marker when checkpoint restore is BEFORE truncation", async () => {
			const truncationId = "trunc-abc"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "Task" },
				{ ts: 500, say: "sliding_window_truncation", contextTruncation: { truncationId, reason: "window" } },
				{ ts: 600, say: "checkpoint_saved", text: "checkpoint-hash" },
				{ ts: 700, say: "user", text: "After checkpoint" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "Task" }], truncationParent: truncationId },
				{
					ts: 499,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId,
				},
				{ ts: 700, role: "user", content: [{ type: "text", text: "After checkpoint" }] },
			]

			// Restore checkpoint at ts=600
			await manager.rewindToTimestamp(600, { includeTargetMessage: true })

			// Truncation should be preserved
			const clineCall = mockTask.overwriteClineMessages.mock.calls[0][0]
			const hasTruncation = clineCall.some((m: any) => m.say === "sliding_window_truncation")
			expect(hasTruncation).toBe(true)

			// Marker should still exist
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasMarker = apiCall.some((m: any) => m.isTruncationMarker)
			expect(hasMarker).toBe(true)
		})

		it("should remove truncation marker when checkpoint restore is AFTER truncation", async () => {
			const truncationId = "trunc-xyz"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "Task" },
				{ ts: 200, say: "checkpoint_saved", text: "checkpoint-hash" },
				{ ts: 300, say: "sliding_window_truncation", contextTruncation: { truncationId, reason: "window" } },
				{ ts: 400, say: "user", text: "After truncation" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "Task" }], truncationParent: truncationId },
				{
					ts: 299,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId,
				},
				{ ts: 400, role: "user", content: [{ type: "text", text: "After truncation" }] },
			]

			// Restore checkpoint at ts=200 (before truncation happened)
			await manager.rewindToTimestamp(200, { includeTargetMessage: true })

			// Truncation should be removed
			const clineCall = mockTask.overwriteClineMessages.mock.calls[0][0]
			const hasTruncation = clineCall.some((m: any) => m.say === "sliding_window_truncation")
			expect(hasTruncation).toBe(false)

			// Marker should be removed
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasMarker = apiCall.some((m: any) => m.isTruncationMarker)
			expect(hasMarker).toBe(false)
		})
	})

	describe("Skip cleanup option", () => {
		it("should NOT call cleanupAfterTruncation when skipCleanup is true", async () => {
			const condenseId = "summary-123"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 150,
					role: "assistant",
					content: [{ type: "text", text: "Response" }],
					condenseParent: condenseId,
				},
				{
					ts: 199,
					role: "assistant",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
			]

			// Rewind with skipCleanup
			await manager.rewindToTimestamp(100, { skipCleanup: true })

			// cleanupAfterTruncation should NOT be called
			expect(cleanupAfterTruncationSpy).not.toHaveBeenCalled()
		})

		it("should call cleanupAfterTruncation by default", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "user", text: "Second" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 200, role: "user", content: [{ type: "text", text: "Second" }] },
			]

			// Rewind without options (skipCleanup defaults to false)
			await manager.rewindToTimestamp(100)

			// cleanupAfterTruncation should be called
			expect(cleanupAfterTruncationSpy).toHaveBeenCalled()
		})

		it("should call cleanupAfterTruncation when skipCleanup is explicitly false", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "user", text: "Second" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 200, role: "user", content: [{ type: "text", text: "Second" }] },
			]

			// Rewind with skipCleanup explicitly false
			await manager.rewindToTimestamp(100, { skipCleanup: false })

			// cleanupAfterTruncation should be called
			expect(cleanupAfterTruncationSpy).toHaveBeenCalled()
		})
	})

	describe("Combined scenarios", () => {
		it("should handle both condense and truncation removal in the same rewind", async () => {
			const condenseId = "summary-123"
			const truncationId = "trunc-456"

			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "condense_context", contextCondense: { condenseId, summary: "Summary" } },
				{ ts: 300, say: "sliding_window_truncation", contextTruncation: { truncationId, reason: "window" } },
				{ ts: 400, say: "user", text: "After both" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{
					ts: 199,
					role: "assistant",
					content: [{ type: "text", text: "Summary" }],
					isSummary: true,
					condenseId,
				},
				{
					ts: 299,
					role: "assistant",
					content: [{ type: "text", text: "..." }],
					isTruncationMarker: true,
					truncationId,
				},
				{ ts: 400, role: "user", content: [{ type: "text", text: "After both" }] },
			]

			// Rewind to ts=100, which removes both
			await manager.rewindToTimestamp(100)

			// Both Summary and marker should be removed
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			const hasSummary = apiCall.some((m: any) => m.isSummary)
			const hasMarker = apiCall.some((m: any) => m.isTruncationMarker)
			expect(hasSummary).toBe(false)
			expect(hasMarker).toBe(false)
		})

		it("should handle empty clineMessages array", async () => {
			mockTask.clineMessages = []
			mockTask.apiConversationHistory = []

			await manager.rewindToIndex(0)

			expect(mockTask.overwriteClineMessages).toHaveBeenCalledWith([])
			// API history write is skipped when nothing changed (optimization)
			expect(mockTask.overwriteApiConversationHistory).not.toHaveBeenCalled()
		})

		it("should handle messages without timestamps in API history", async () => {
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "user", text: "Second" },
			]

			mockTask.apiConversationHistory = [
				{ role: "system", content: [{ type: "text", text: "System message" }] }, // No ts
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 200, role: "user", content: [{ type: "text", text: "Second" }] },
			]

			await manager.rewindToTimestamp(100)

			// Should keep system message (no ts) and message at ts=100
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(1)
			expect(apiCall[0].role).toBe("system")
		})
	})

	describe("Race condition handling", () => {
		it("should preserve assistant message when clineMessage timestamp is earlier due to async execution", async () => {
			// This test reproduces the bug where deleting a user_feedback clineMessage
			// incorrectly removes an assistant API message that was added AFTER the
			// clineMessage (due to async tool execution during streaming).
			//
			// Timeline (race condition scenario):
			// - T1 (100): clineMessage "user_feedback" created during tool execution
			// - T2 (200): assistant API message added when stream completes
			// - T3 (300): user API message (tool_result) added after pWaitFor
			//
			// When deleting the clineMessage at T1, we should:
			// - Keep the assistant message at T2
			// - Remove the user message at T3

			mockTask.clineMessages = [
				{ ts: 50, say: "user", text: "Initial request" },
				{ ts: 100, say: "user_feedback", text: "tell me a joke 3" }, // Race: created BEFORE assistant API msg
			]

			mockTask.apiConversationHistory = [
				{ ts: 50, role: "user", content: [{ type: "text", text: "Initial request" }] },
				{
					ts: 200, // Race: added AFTER clineMessage at ts=100
					role: "assistant",
					content: [{ type: "tool_use", id: "tool_1", name: "attempt_completion", input: {} }],
				},
				{
					ts: 300,
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "tool_1", content: "tell me a joke 3" }],
				},
			]

			// Delete the user_feedback clineMessage at ts=100
			await manager.rewindToTimestamp(100)

			// The fix ensures we find the first API user message at or after cutoff (ts=300)
			// and use that as the actual cutoff, preserving the assistant message (ts=200)
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(2)
			expect(apiCall[0].ts).toBe(50) // Initial user message preserved
			expect(apiCall[1].ts).toBe(200) // Assistant message preserved (was incorrectly removed before fix)
			expect(apiCall[1].role).toBe("assistant")
		})

		it("should handle normal case where timestamps are properly ordered", async () => {
			// Normal case: clineMessage timestamp aligns with API message timestamp
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "user_feedback", text: "Feedback" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 150, role: "assistant", content: [{ type: "text", text: "Response" }] },
				{ ts: 200, role: "user", content: [{ type: "text", text: "Feedback" }] },
			]

			await manager.rewindToTimestamp(200)

			// Should keep messages before the user message at ts=200
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(2)
			expect(apiCall[0].ts).toBe(100)
			expect(apiCall[1].ts).toBe(150)
		})

		it("should fall back to original cutoff when no user message found at or after cutoff", async () => {
			// Edge case: no API user message at or after the cutoff timestamp
			mockTask.clineMessages = [
				{ ts: 100, say: "user", text: "First" },
				{ ts: 200, say: "assistant", text: "Response" },
				{ ts: 300, say: "assistant", text: "Another response" },
			]

			mockTask.apiConversationHistory = [
				{ ts: 100, role: "user", content: [{ type: "text", text: "First" }] },
				{ ts: 150, role: "assistant", content: [{ type: "text", text: "Response" }] },
				{ ts: 250, role: "assistant", content: [{ type: "text", text: "Another response" }] },
				// No user message at or after ts=200
			]

			await manager.rewindToTimestamp(200)

			// Falls back to original behavior: keep messages with ts < 200
			// This removes the assistant message at ts=250
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(2)
			expect(apiCall[0].ts).toBe(100)
			expect(apiCall[1].ts).toBe(150)
		})

		it("should handle multiple assistant messages before the user message in race condition", async () => {
			// Complex race scenario: multiple assistant messages added before user message
			mockTask.clineMessages = [
				{ ts: 50, say: "user", text: "Initial" },
				{ ts: 100, say: "user_feedback", text: "Feedback" }, // Race condition
			]

			mockTask.apiConversationHistory = [
				{ ts: 50, role: "user", content: [{ type: "text", text: "Initial" }] },
				{ ts: 150, role: "assistant", content: [{ type: "text", text: "First assistant msg" }] }, // After clineMessage
				{ ts: 200, role: "assistant", content: [{ type: "text", text: "Second assistant msg" }] }, // After clineMessage
				{ ts: 250, role: "user", content: [{ type: "text", text: "Feedback" }] },
			]

			await manager.rewindToTimestamp(100)

			// Should preserve both assistant messages (ts=150, ts=200) because the first
			// user message at or after cutoff is at ts=250
			const apiCall = mockTask.overwriteApiConversationHistory.mock.calls[0][0]
			expect(apiCall).toHaveLength(3)
			expect(apiCall[0].ts).toBe(50)
			expect(apiCall[1].ts).toBe(150)
			expect(apiCall[1].role).toBe("assistant")
			expect(apiCall[2].ts).toBe(200)
			expect(apiCall[2].role).toBe("assistant")
		})
	})
})
