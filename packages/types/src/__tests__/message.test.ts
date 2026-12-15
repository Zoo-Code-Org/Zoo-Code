// pnpm --filter @roo-code/types test src/__tests__/message.test.ts

import {
	clineAsks,
	clineMessageSchema,
	getCompletionCheckpoint,
	isIdleAsk,
	isInteractiveAsk,
	isResumableAsk,
	isNonBlockingAsk,
	type ClineMessage,
} from "../message.js"

describe("ask messages", () => {
	test("all ask messages are classified", () => {
		for (const ask of clineAsks) {
			expect(
				isIdleAsk(ask) || isInteractiveAsk(ask) || isResumableAsk(ask) || isNonBlockingAsk(ask),
				`${ask} is not classified`,
			).toBe(true)
		}
	})
})

describe("clineMessageSchema autoApprovalDecision", () => {
	it.each(["approve", "deny"] as const)("accepts %s", (autoApprovalDecision) => {
		expect(clineMessageSchema.safeParse({ ts: 1, type: "ask", ask: "command", autoApprovalDecision }).success).toBe(
			true,
		)
	})

	it("rejects invalid decisions", () => {
		expect(
			clineMessageSchema.safeParse({ ts: 1, type: "ask", ask: "command", autoApprovalDecision: "ask" }).success,
		).toBe(false)
	})
})

describe("clineMessageSchema instruction refresh warning", () => {
	it("preserves source paths and error codes in warning text", () => {
		const message: ClineMessage = {
			ts: 1,
			type: "say",
			say: "instruction_refresh_warning",
			text: "/workspace/.roorules (EACCES)\n/workspace/AGENTS.md (UNKNOWN)",
		}

		expect(clineMessageSchema.parse(message)).toEqual(message)
	})

	it("rejects an unknown warning type", () => {
		expect(
			clineMessageSchema.safeParse({ ts: 1, type: "say", say: "instruction_refresh_warning_unknown" }).success,
		).toBe(false)
	})
})

describe("clineMessageSchema initialPromptSegments", () => {
	const message = { ts: 1, type: "say", say: "text", text: "User text with generated context" }

	it("preserves both sources and accepts legacy rows without segments", () => {
		const input = {
			...message,
			initialPromptSegments: [
				{ source: "user", text: "User text" },
				{ source: "generated", text: " with generated context" },
			],
		}
		expect(clineMessageSchema.parse(input)).toEqual(input)
		expect(clineMessageSchema.parse(message)).toEqual(message)
	})

	it.each([
		{ source: "unknown", text: "user text" },
		{ source: "user", text: 42 },
	])("rejects invalid segment %#", (segment) => {
		const parsed = clineMessageSchema.safeParse({ ...message, initialPromptSegments: [segment] })
		expect(parsed.success).toBe(false)
		if (!parsed.success) expect(parsed.error.issues[0]?.path.slice(0, 2)).toEqual(["initialPromptSegments", 0])
	})
})

describe("getCompletionCheckpoint", () => {
	it("returns the first checkpoint after the latest user prompt before completion", () => {
		const messages: ClineMessage[] = [
			{ type: "say", say: "text", ts: 1, text: "Initial task" },
			{ type: "say", say: "checkpoint_saved", ts: 2, text: "initial-checkpoint" },
			{ type: "say", say: "completion_result", ts: 3, text: "First completion" },
			{ type: "say", say: "user_feedback", ts: 4, text: "Change it" },
			{ type: "say", say: "checkpoint_saved", ts: 5, text: "latest-prompt-checkpoint" },
			{ type: "say", say: "checkpoint_saved", ts: 6, text: "later-edit-checkpoint" },
			{ type: "ask", ask: "completion_result", ts: 7, text: "", partial: false },
		]

		expect(getCompletionCheckpoint(messages)).toEqual({
			ts: 5,
			commitHash: "latest-prompt-checkpoint",
		})
	})

	it("returns the first checkpoint after an initial task row before completion", () => {
		const messages: ClineMessage[] = [
			{ type: "say", say: "task", ts: 1, text: "Initial task" },
			{ type: "say", say: "checkpoint_saved", ts: 2, text: "checkpoint-after-initial-task" },
			{ type: "ask", ask: "completion_result", ts: 3, text: "Task complete", partial: false },
		]

		expect(getCompletionCheckpoint(messages)).toEqual({
			ts: 2,
			commitHash: "checkpoint-after-initial-task",
		})
	})

	it("returns undefined when completion has no checkpoint after the latest user prompt", () => {
		const messages: ClineMessage[] = [
			{ type: "say", say: "text", ts: 1, text: "Initial task" },
			{ type: "say", say: "checkpoint_saved", ts: 2, text: "initial-checkpoint" },
			{ type: "say", say: "user_feedback", ts: 3, text: "Change it" },
			{ type: "ask", ask: "completion_result", ts: 4, text: "", partial: false },
		]

		expect(getCompletionCheckpoint(messages)).toBeUndefined()
	})
})
