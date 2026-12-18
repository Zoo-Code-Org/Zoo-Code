import type { ClineMessage } from "@roo-code/types"
import { fileChangesFromMessages } from "../components/chat/utils/fileChangesFromMessages"

function msg(overrides: Partial<ClineMessage> & { text: string }): ClineMessage {
	return {
		type: "say",
		say: "tool",
		ts: Date.now(),
		partial: false,
		...overrides,
	}
}

describe("fileChangesFromMessages", () => {
	it("returns empty array for undefined messages", () => {
		expect(fileChangesFromMessages(undefined)).toEqual([])
	})

	it("returns empty array for empty messages", () => {
		expect(fileChangesFromMessages([])).toEqual([])
	})

	it("ignores non-tool messages", () => {
		const messages: ClineMessage[] = [
			msg({ type: "say", say: "text", text: "hello" }),
			msg({ type: "ask", ask: "followup", text: "world" }),
		]
		expect(fileChangesFromMessages(messages)).toEqual([])
	})

	it("ignores tool messages with non-file-edit tool type", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "read_file", path: "a.ts" }),
			}),
		]
		expect(fileChangesFromMessages(messages)).toEqual([])
	})

	it("skips partial messages", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				partial: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "src/file.ts",
					diff: "+x",
				}),
			}),
		]
		expect(fileChangesFromMessages(messages)).toEqual([])
	})

	it("excludes ask tool file-edit when isAnswered is false or undefined", () => {
		const payload = JSON.stringify({
			tool: "appliedDiff",
			path: "src/foo.ts",
			diff: "+line",
		})
		expect(fileChangesFromMessages([msg({ type: "ask", ask: "tool", text: payload, isAnswered: false })])).toEqual(
			[],
		)
		expect(fileChangesFromMessages([msg({ type: "ask", ask: "tool", text: payload })])).toEqual([])
	})

	it("includes ask tool file-edit when isAnswered is true", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "src/foo.ts",
					diff: "+line",
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result).toHaveLength(1)
		expect(result[0].path).toBe("src/foo.ts")
	})

	it("extracts single-file edit from ask tool message", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "src/foo.ts",
					diff: "@@ -1 +1 @@\n+line",
					diffStats: { added: 1, removed: 0 },
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result).toHaveLength(1)
		expect(result[0]).toEqual({
			path: "src/foo.ts",
			diff: "@@ -1 +1 @@\n+line",
			diffStats: { added: 1, removed: 0 },
			ts: messages[0].ts,
			hasOriginalContent: false,
		})
	})

	it("extracts single-file edit from say tool message", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "say",
				say: "tool",
				text: JSON.stringify({
					tool: "editedExistingFile",
					path: "lib/bar.ts",
					diff: "-old\n+new",
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result).toHaveLength(1)
		expect(result[0].path).toBe("lib/bar.ts")
		expect(result[0].diff).toBe("-old\n+new")
	})

	it("uses content when diff is missing for single-file", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "newFileCreated",
					path: "new.ts",
					content: "full file content",
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result).toHaveLength(1)
		expect(result[0].diff).toBe("full file content")
	})

	it("ignores single-file tool when path is missing", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "appliedDiff",
					diff: "something",
				}),
			}),
		]
		expect(fileChangesFromMessages(messages)).toEqual([])
	})

	it("ignores single-file tool when diff and content are empty", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "x.ts",
				}),
			}),
		]
		expect(fileChangesFromMessages(messages)).toEqual([])
	})

	it("extracts from batchDiffs", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					batchDiffs: [
						{ path: "a.ts", content: "content a" },
						{ path: "b.ts", diffs: [{ content: "content b" }] },
						{ path: "c.ts" }, // no content
					],
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result).toHaveLength(2)
		expect(result[0]).toEqual({ path: "a.ts", diff: "content a", ts: messages[0].ts, hasOriginalContent: false })
		expect(result[1].path).toBe("b.ts")
		expect(result[1].diff).toBe("content b")
	})

	it("includes diffStats from batchDiffs when present", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					batchDiffs: [
						{
							path: "f.ts",
							content: "x",
							diffStats: { added: 2, removed: 1 },
						},
					],
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result[0].diffStats).toEqual({ added: 2, removed: 1 })
	})

	it("recognizes all ClineSayTool file-edit tool names (editedExistingFile, appliedDiff, newFileCreated)", () => {
		const tools = ["editedExistingFile", "appliedDiff", "newFileCreated"]
		for (const tool of tools) {
			const messages: ClineMessage[] = [
				msg({
					type: "ask",
					ask: "tool",
					isAnswered: true,
					text: JSON.stringify({
						tool,
						path: "f.ts",
						diff: "d",
					}),
				}),
			]
			const result = fileChangesFromMessages(messages)
			expect(result).toHaveLength(1)
			expect(result[0].path).toBe("f.ts")
		}
	})

	it("returns multiple entries for multiple file-edit messages", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "first.ts",
					diff: "a",
				}),
			}),
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({
					tool: "editedExistingFile",
					path: "second.ts",
					diff: "b",
				}),
			}),
		]
		const result = fileChangesFromMessages(messages)
		expect(result).toHaveLength(2)
		expect(result[0].path).toBe("first.ts")
		expect(result[1].path).toBe("second.ts")
	})

	it("skips invalid JSON in message text", () => {
		const messages: ClineMessage[] = [
			msg({
				type: "ask",
				ask: "tool",
				text: "not json",
			}),
		]
		expect(fileChangesFromMessages(messages)).toEqual([])
	})
	describe("original content (omitted by the extension to keep the webview small)", () => {
		const editMessage = (payload: Record<string, unknown>) =>
			msg({
				type: "ask",
				ask: "tool",
				isAnswered: true,
				text: JSON.stringify({ tool: "appliedDiff", path: "src/foo.ts", diff: "d", ...payload }),
			})

		it("keeps an inline originalContent and marks the entry as having one", () => {
			const message = editMessage({ originalContent: "old file" })
			const [entry] = fileChangesFromMessages([message])

			expect(entry.originalContent).toBe("old file")
			expect(entry.hasOriginalContent).toBe(true)
			expect(entry.ts).toBe(message.ts)
		})

		it("marks an entry whose originalContent was omitted (originalContentLength) as requestable", () => {
			const message = editMessage({ originalContentLength: 4096 })
			const [entry] = fileChangesFromMessages([message])

			expect(entry.originalContent).toBeUndefined()
			expect(entry.hasOriginalContent).toBe(true)
			expect(entry.ts).toBe(message.ts)
		})

		it("treats an empty inline originalContent (a new file) as an original", () => {
			const [entry] = fileChangesFromMessages([editMessage({ originalContent: "" })])

			expect(entry.originalContent).toBe("")
			expect(entry.hasOriginalContent).toBe(true)
		})

		it("marks an entry without any original as not having one", () => {
			const [entry] = fileChangesFromMessages([editMessage({})])

			expect(entry.hasOriginalContent).toBe(false)
		})
	})

	// `isAnswered` says that an ask was resolved, not that its edit was approved.
	// A failed partial ask is finalized without running its edit. New records carry
	// `toolApproval`; records from before that field keep the old rule (#2504).
	describe("lists an answered edit if and only if it was approved (issue #2504)", () => {
		const payload = JSON.stringify({ tool: "appliedDiff", path: "src/foo.ts", diff: "+line" })
		const edit = (overrides: Partial<ClineMessage>) =>
			msg({ type: "ask", ask: "tool", isAnswered: true, text: payload, ...overrides })

		it("includes an edit the user approved", () => {
			expect(fileChangesFromMessages([edit({ toolApproval: "approved" })])).toHaveLength(1)
		})

		it("includes an edit the automatic policy approved", () => {
			expect(
				fileChangesFromMessages([edit({ toolApproval: "approved", autoApprovalDecision: "approve" })]),
			).toHaveLength(1)
		})

		it("excludes a partial ask the system closed after the tool failed: the edit never ran", () => {
			expect(fileChangesFromMessages([edit({ toolApproval: "finalized" })])).toEqual([])
		})

		it("excludes a rejected edit", () => {
			expect(fileChangesFromMessages([edit({ toolApproval: "rejected" })])).toEqual([])
		})

		it("excludes the record of an automatic policy denial (the Task.ask deny stamp)", () => {
			expect(fileChangesFromMessages([edit({ toolApproval: "rejected", autoApprovalDecision: "deny" })])).toEqual(
				[],
			)
		})

		it("keeps an answered edit whose record predates the outcome", () => {
			expect(fileChangesFromMessages([edit({})])).toHaveLength(1)
		})

		it("filters mixed edit outcomes independently and preserves retained order", () => {
			const makeEdit = (
				path: string,
				diff: string,
				ts: number,
				messageId: string,
				toolApproval?: ClineMessage["toolApproval"],
			) =>
				edit({
					ts,
					messageId,
					text: JSON.stringify({ tool: "appliedDiff", path, diff }),
					...(toolApproval === undefined ? {} : { toolApproval }),
				})

			const messages = [
				makeEdit("approved.ts", "+approved", 1, "approved", "approved"),
				makeEdit("rejected.ts", "+rejected", 2, "rejected", "rejected"),
				makeEdit("finalized.ts", "+finalized", 3, "finalized", "finalized"),
				makeEdit("legacy.ts", "+legacy", 4, "legacy"),
			]

			expect(fileChangesFromMessages(messages)).toStrictEqual([
				{
					path: "approved.ts",
					diff: "+approved",
					diffStats: undefined,
					originalContent: undefined,
					ts: 1,
					messageId: "approved",
					hasOriginalContent: false,
				},
				{
					path: "legacy.ts",
					diff: "+legacy",
					diffStats: undefined,
					originalContent: undefined,
					ts: 4,
					messageId: "legacy",
					hasOriginalContent: false,
				},
			])
		})

		// The invariant of docs/architecture/tla/FileChangesPanel.tla, over every
		// record shape: a non-partial answered edit is in the panel exactly when it
		// was approved. A record without an outcome follows the legacy answered rule.
		const approvals = [undefined, "approved", "rejected", "finalized"] as const
		const cases = [false, true].flatMap((partial) =>
			[false, true].flatMap((isAnswered) =>
				approvals.map((toolApproval) => {
					const approved = toolApproval === undefined || toolApproval === "approved"
					return {
						name: `partial=${partial} answered=${isAnswered} toolApproval=${toolApproval}`,
						message: msg({
							type: "ask",
							ask: "tool",
							text: payload,
							partial,
							isAnswered,
							...(toolApproval === undefined ? {} : { toolApproval }),
						}),
						expected: !partial && isAnswered && approved ? 1 : 0,
					}
				}),
			),
		)

		it.each(cases)("truth table: $name -> $expected", ({ message, expected }) => {
			expect(fileChangesFromMessages([message])).toHaveLength(expected)
		})
	})
})
