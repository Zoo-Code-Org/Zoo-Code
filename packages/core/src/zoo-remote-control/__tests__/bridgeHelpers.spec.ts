import { describe, expect, it } from "vitest"

import { providerIdentifiers, TaskStatus, type ClineAsk, type ClineMessage } from "@roo-code/types"

import type { ZooRemoteEvent } from "../types.js"
import {
	askTakingText,
	assertOnProvider,
	currentStatusEventType,
	isOnProvider,
	isOutdatedCompletion,
	isStaleAskResponse,
	waitingAsk,
	wasDeletedFrom,
	withoutDeletedMessages,
	withoutEventsInSnapshot,
	withoutStatusesUpTo,
} from "../bridgeHelpers.js"

describe("currentStatusEventType", () => {
	const said: ClineMessage = { ts: 1, type: "say", say: "text" }
	const result: ClineMessage = { ts: 2, type: "ask", ask: "completion_result" }

	it.each([
		["task_active", TaskStatus.Running, [said], false],
		["task_active", TaskStatus.Running, [], false],
		["task_active", TaskStatus.Running, [result, said], true],
		["task_active", TaskStatus.Running, [{ ...result, partial: true }], false],
		["task_idle", TaskStatus.Running, [said, result], false],
		["task_active", TaskStatus.Running, [said, result], true],
		["task_idle", TaskStatus.Running, [said, said, result], false],
		["task_active", TaskStatus.Running, [said, said, result], true],
		["task_idle", TaskStatus.Idle, [said, result], false],
		["task_interactive", TaskStatus.Interactive, [said], false],
		["task_resumable", TaskStatus.Resumable, [said], false],
	])(
		"is %s for a task that is %s with the messages %j, answered: %s",
		(type, taskStatus, clineMessages, answered) => {
			expect(
				currentStatusEventType(
					{ abort: false, taskStatus, clineMessages, runState: { phase: "running" } },
					() => answered,
				),
			).toBe(type)
		},
	)

	it.each([
		["task_completed", [said, result], true],
		// This window has no mark when the result was accepted before it started.
		["task_completed", [said, result], false],
		// Condensing the context adds a message without starting a new turn.
		["task_completed", [result, said], true],
	])(
		"is %s for a task whose result was accepted, with the messages %j, answered: %s",
		(type, clineMessages, answered) => {
			const task = {
				abort: false,
				taskStatus: TaskStatus.Running,
				clineMessages,
				runState: { phase: "completed" },
			}
			expect(currentStatusEventType(task, () => answered)).toBe(type)
		},
	)

	it.each([
		[TaskStatus.Running, "running"],
		[TaskStatus.Interactive, "running"],
		[TaskStatus.Running, "completed"],
	])("is task_aborted for a stopped task that is still open, whose last status was %s, %s", (taskStatus, phase) => {
		const task = { abort: true, taskStatus, clineMessages: [said], runState: { phase } }
		expect(currentStatusEventType(task, () => false)).toBe("task_aborted")
	})
})

describe("isOutdatedCompletion", () => {
	const completed = { type: "task_completed", taskId: "t1" } as const

	it.each([
		["a reopened copy is open", completed, { taskId: "t1", runState: { phase: "running" } }, true],
		["the task itself is open", completed, { taskId: "t1", runState: { phase: "completed" } }, false],
		["another task is open", completed, { taskId: "t2", runState: { phase: "running" } }, false],
		["no task is open", completed, undefined, false],
		[
			"it is another event",
			{ type: "task_resumable", taskId: "t1" } as const,
			{ taskId: "t1", runState: { phase: "running" } },
			false,
		],
	])("when %s", (_case, event, open, outdated) => {
		expect(isOutdatedCompletion(event, open)).toBe(outdated)
	})
})

describe("wasDeletedFrom", () => {
	const message = (ts: number, messageId?: string): ClineMessage => ({ ts, type: "say", say: "text", messageId })
	const task = { taskId: "t1", clineMessages: [message(1), message(2, "a")] }

	it.each([
		["a message that is still there", task, "t1", message(1), false],
		["a message with an ID that is still there", task, "t1", message(2, "a"), false],
		["a message that is gone", task, "t1", message(3), true],
		["another message with the same timestamp", task, "t1", message(2, "b"), true],
		["a message of a task that is not the open one", task, "t2", message(3), false],
		["a message when no task is open", undefined, "t1", message(3), false],
	])("knows about %s", (_case, open, taskId, message, deleted) => {
		expect(wasDeletedFrom(open, { taskId, message })).toBe(deleted)
	})
})

describe("withoutStatusesUpTo", () => {
	it("drops only the task's own statuses, up to the given number", () => {
		const event = (seq: number, type: ZooRemoteEvent["type"], taskId = "t1") => ({
			seq,
			type,
			taskId,
			timestamp: seq,
		})
		const kept = [
			event(1, "message"),
			event(1, "mode_switched"),
			event(2, "task_idle", "t2"),
			event(3, "task_active"),
		]
		const dropped = [event(1, "task_idle"), event(2, "task_aborted")]
		expect(withoutStatusesUpTo([...dropped, ...kept] as ZooRemoteEvent[], "t1", 2)).toEqual(kept)
	})
})

describe("withoutDeletedMessages", () => {
	it("drops only the task's messages that the user deleted", () => {
		const event = (seq: number, ts?: number, taskId = "t1") =>
			({
				type: ts === undefined ? "task_idle" : "message",
				taskId,
				seq,
				timestamp: seq,
				...(ts === undefined ? {} : { message: { ts, type: "say" } }),
			}) as ZooRemoteEvent
		const [kept, deleted, otherTask, status, keptUpdate] = [
			event(1, 10),
			event(2, 20),
			event(3, 20, "t2"),
			event(4),
			event(5, 10),
		]
		const task = { taskId: "t1", clineMessages: [{ ts: 10, type: "say" }] as ClineMessage[] }
		expect(withoutDeletedMessages([kept, deleted, otherTask, status, keptUpdate], task)).toEqual([
			kept,
			otherTask,
			status,
			keptUpdate,
		])
	})
})

describe("withoutEventsInSnapshot", () => {
	const event = (seq: number, ts: number | undefined, taskId = "t1", isAnswered?: boolean) =>
		({
			type: ts === undefined ? "task_idle" : "message",
			taskId,
			seq,
			timestamp: seq,
			...(ts === undefined ? {} : { message: { ts, type: "ask", ...(isAnswered ? { isAnswered } : {}) } }),
		}) as ZooRemoteEvent

	it("drops only older versions of the task's messages, and keeps an answered mark the snapshot needs", () => {
		const older = event(1, 10)
		const answered = event(2, 10, "t1", true)
		const answeredButDeleted = event(3, 99, "t1", true)
		const status = event(4, undefined)
		const otherTask = event(5, 10, "t2")
		const lastCovered = event(6, 10)
		const newer = event(7, 10)

		const kept = withoutEventsInSnapshot(
			[older, answered, answeredButDeleted, status, otherTask, lastCovered, newer],
			"t1",
			6,
			[{ ts: 10 }],
		)
		expect(kept).toEqual([answered, status, otherTask, newer])
	})

	it("tells messages with the same timestamp apart by their ID", () => {
		const answered = (seq: number, messageId: string) => {
			const { message, ...rest } = event(seq, 42, "t1", true)
			return { ...rest, message: { ...message, messageId } } as ZooRemoteEvent
		}
		const kept = withoutEventsInSnapshot([answered(1, "a"), answered(2, "b")], "t1", 2, [
			{ messageId: "b", ts: 42 },
		])
		expect(kept).toEqual([answered(2, "b")])
	})
})

import {
	classifyRemoteControlHttpResult,
	generateZooRemoteInstanceId,
	isRemoteAuthBlockedStatus,
	isRemoteNotFoundStatus,
	partialFlushDecision,
	readTaskMode,
	remoteMessageKey,
	requeueRemoteEventsKeepingNewest,
	resolveRemoteMessageAction,
	blockingAsk,
	partitionRemoteCommands,
	remotePollsToSkip,
	nextZooRemoteEventSeq,
	isRemoteRetryableStatus,
	chunkRemoteEvents,
	workspaceNicknameFromFsPath,
} from "../bridgeHelpers.js"

describe("bridgeHelpers", () => {
	it("keeps valid commands when one entry in the batch is invalid", () => {
		const batch = partitionRemoteCommands({
			commands: [
				{ commandId: "bad", type: "nope" },
				{ commandId: "good", type: "message", taskId: "t1", payload: { text: "hi" } },
				{ commandId: "", type: "nope" },
				{ commandId: "start", type: "start_task", payload: { text: "go" } },
				{ commandId: "x".repeat(201), type: "nope" },
				{ commandId: "..", type: "message", payload: { text: "hi" } },
				{ type: "message" },
				{ commandId: "deny", type: "deny_ask", taskId: "t1", payload: { askTs: 7 } },
			],
		})
		expect(batch).toEqual({
			commands: [
				{ commandId: "good", type: "message", taskId: "t1", payload: { text: "hi" } },
				{ commandId: "start", type: "start_task", payload: { text: "go" } },
				{ commandId: "deny", type: "deny_ask", taskId: "t1", payload: { askTs: 7 } },
			],
			invalidCommandIds: ["bad"],
		})
		expect(partitionRemoteCommands({ commands: "nope" })).toBeUndefined()
		expect(partitionRemoteCommands({})).toBeUndefined()
		expect(partitionRemoteCommands({ commands: null })).toEqual({ commands: [], invalidCommandIds: [] })
		expect(partitionRemoteCommands(null)).toBeUndefined()
	})

	it("reads how soon to poll again, and ignores a value that is not a number", () => {
		expect(partitionRemoteCommands({ commands: [], nextPollMs: 6_000 })?.nextPollMs).toBe(6_000)
		expect(partitionRemoteCommands({ commands: [], nextPollMs: "6000" })).toStrictEqual({
			commands: [],
			invalidCommandIds: [],
		})
	})

	it.each([
		[undefined, 0],
		[0, 0],
		[-5_000, 0],
		[2_000, 0],
		[6_000, 2],
		[2_100, 1],
		[2_900, 1],
		[10_000, 4],
		[3_600_000, 4],
	])("turns a wait of %s ms into %i skipped polls, and never waits longer than 10 seconds", (nextPollMs, skipped) => {
		expect(remotePollsToSkip(nextPollMs, 2_000)).toBe(skipped)
	})

	it("acks overflow past the batch limit as failed instead of running it late", () => {
		const commands = Array.from({ length: 27 }, (_, i) => ({
			commandId: `c${i}`,
			...(i % 2
				? { type: "switch_mode", payload: { mode: `mode-${i}` } }
				: { type: "start_task", payload: { text: `go ${i}` } }),
		}))
		const batch = partitionRemoteCommands({ commands: [...commands, { commandId: "", type: "nope" }] })
		expect(batch?.commands).toEqual(commands.slice(0, 25))
		expect(batch?.invalidCommandIds).toEqual(["c25", "c26"])
	})

	it("finds a blocking ask when a later say was appended", () => {
		const messages = [
			{ ts: 42, type: "ask", partial: false },
			{ ts: 50, type: "say", partial: false },
		]
		expect(blockingAsk(messages, 42, false)).toBe(messages[0])
		expect(blockingAsk(messages, 42, true)).toBeUndefined()
		const sameTime = [{ type: "say" }, { type: "ask", ask: "command" }, { type: "ask", ask: "followup" }].map(
			(message) => ({ ts: 42, ...message }),
		)
		expect(blockingAsk(sameTime, 42, false)).toBe(sameTime[2])
		expect(blockingAsk([{ ts: 42, type: "ask", partial: true }], 42, false)).toBeUndefined()
		const answered = { ts: 42, type: "ask", isAnswered: true }
		expect(blockingAsk([answered], 42, false)).toBeUndefined()
		const open = { ts: 42, type: "ask" }
		expect(blockingAsk([answered, open], 42, false)).toBe(open)
		expect(blockingAsk(messages, 50, false)).toBeUndefined()
	})

	it("derives a nickname from posix and windows paths", () => {
		expect(workspaceNicknameFromFsPath("/Users/me/proj/")).toBe("proj")
		expect(workspaceNicknameFromFsPath("C:\\Users\\me\\proj\\")).toBe("proj")
		expect(workspaceNicknameFromFsPath("///")).toBeUndefined()
		expect(workspaceNicknameFromFsPath(undefined)).toBeUndefined()
	})

	it("prefers messageId for remote message keys", () => {
		expect(remoteMessageKey("t1", { messageId: "m1", ts: 9 })).toBe("m1")
		expect(remoteMessageKey("t1", { ts: 9 })).toBe("t1:9")
	})

	it("resolves message actions from explicit values or partial flag", () => {
		expect(resolveRemoteMessageAction("created", true)).toBe("created")
		expect(resolveRemoteMessageAction("updated", false)).toBe("updated")
		expect(resolveRemoteMessageAction(undefined, true)).toBe("updated")
		expect(resolveRemoteMessageAction(undefined, false)).toBe("created")
	})

	describe("requeueRemoteEventsKeepingNewest", () => {
		const event = (seq: number, type: ZooRemoteEvent["type"] = "message", taskId = "t1"): ZooRemoteEvent => ({
			type,
			taskId,
			seq,
			timestamp: seq,
		})
		const one = event(1)
		const two = event(2)
		const three = event(3)
		const four = event(4)

		it.each([
			{ max: 0, kept: [] },
			{ max: -1, kept: [] },
			{ max: 0.5, kept: [] },
			{ max: 1, kept: [four] },
			{ max: 3, kept: [two, three, four] },
			{ max: 4, kept: [one, two, three, four] },
			{ max: 9, kept: [one, two, three, four] },
		])("keeps the newest $max events, the failed ones first", ({ max, kept }) => {
			expect(requeueRemoteEventsKeepingNewest([one, two], [three, four], max)).toEqual(kept)
		})

		it("keeps the last status of each task when newer messages push the rest out", () => {
			const started = event(1, "task_active", "child")
			const done = event(2, "task_completed", "child")
			const active = event(3, "task_active")
			const newest = [event(5), event(6)]
			const messages = [four, ...newest]

			expect(requeueRemoteEventsKeepingNewest([started, done], [active, ...messages], 4)).toEqual([
				done,
				active,
				...newest,
			])
			expect(requeueRemoteEventsKeepingNewest([started, done], [active, ...messages], 1)).toEqual([active])
		})

		it("keeps that a task finished when a mode switch for the same task comes after it", () => {
			const done = event(1, "task_completed")
			const modeSwitched = event(2, "mode_switched")

			expect(requeueRemoteEventsKeepingNewest([done, modeSwitched], [three, four], 3)).toEqual([
				done,
				three,
				four,
			])
		})
	})

	it("reports a command with an unsupported payload field as invalid instead of dropping the field", () => {
		const start = { commandId: "c1", type: "start_task", payload: { text: "describe this", images: ["a"] } }
		expect(partitionRemoteCommands({ commands: [start] })).toEqual({ commands: [], invalidCommandIds: ["c1"] })
	})

	it("decides when partial flushes should arm, wait, or flush", () => {
		expect(partialFlushDecision(0, 100, 75)).toBe("arm")
		expect(partialFlushDecision(100, 150, 75)).toBe("wait")
		expect(partialFlushDecision(100, 175, 75)).toBe("flush")
		expect(partialFlushDecision(100, 200, 75)).toBe("flush")
	})

	it("classifies remote HTTP statuses", () => {
		expect(isRemoteAuthBlockedStatus(401)).toBe(true)
		expect(isRemoteAuthBlockedStatus(402)).toBe(true)
		expect(isRemoteAuthBlockedStatus(403)).toBe(true)
		expect(isRemoteAuthBlockedStatus(404)).toBe(false)
		expect(isRemoteAuthBlockedStatus(undefined)).toBe(false)
		expect(isRemoteNotFoundStatus(404)).toBe(true)
		expect(isRemoteNotFoundStatus(500)).toBe(false)
		expect(isRemoteNotFoundStatus(undefined)).toBe(false)
		expect(classifyRemoteControlHttpResult({ ok: false, status: 401 })).toBe("auth_blocked")
		expect(classifyRemoteControlHttpResult({ ok: false, status: 404 })).toBe("unavailable")
		expect(classifyRemoteControlHttpResult({ ok: true, status: 200 })).toBe("success")
		expect(classifyRemoteControlHttpResult({ ok: false, status: 500 })).toBe("failed")
	})

	it("derives event seq from the clock and keeps it strictly increasing", () => {
		expect(nextZooRemoteEventSeq(0, 1_700_000_000_000)).toBe(1_700_000_000_000_000)
		// A snapshot stored right before cannot outrank the next event: one millisecond is 1000 seq.
		expect(nextZooRemoteEventSeq(1_700_000_000_000_000, 1_700_000_000_000)).toBe(1_700_000_000_000_001)
		expect(nextZooRemoteEventSeq(5, 0)).toBe(6)
		expect(Number.isSafeInteger(nextZooRemoteEventSeq(0, Date.UTC(2100, 0, 1)))).toBe(true)
	})

	it("retries only transient failures", () => {
		for (const status of [undefined, 0, 408, 429, 500, 503]) expect(isRemoteRetryableStatus(status)).toBe(true)
		for (const status of [400, 404, 413, 422]) expect(isRemoteRetryableStatus(status)).toBe(false)
	})

	it("splits event batches by size and count", () => {
		const events = Array.from({ length: 5 }, (_, i) => ({ i, text: "x".repeat(100) }))
		const [a, b, c, d, e] = events
		expect(chunkRemoteEvents(events, 250)).toEqual([[a, b], [c, d], [e]])
		expect(chunkRemoteEvents(events, 10_000, 2)).toEqual([[a, b], [c, d], [e]])
		// One event larger than the budget still goes out whole, on its own.
		const oversized = { text: "y".repeat(500) }
		expect(chunkRemoteEvents([a, oversized, b], 250)).toEqual([[a], [oversized], [b]])
	})

	it("counts the array's brackets and commas in the batch size", () => {
		const event = { type: "task_idle", taskId: "t", timestamp: 1 }
		const size = JSON.stringify(event).length
		const other = { ...event, timestamp: 2 }
		const third = { ...event, timestamp: 3 }
		expect(chunkRemoteEvents([event, other], 2 * size + 3)).toEqual([[event, other]])
		expect(chunkRemoteEvents([event, other], 2 * size + 2)).toEqual([[event], [other]])
		expect(chunkRemoteEvents([event, other, third], 2 * size + 3)).toEqual([[event, other], [third]])
	})

	it("reads no mode from a task that is still loading it", () => {
		const loading = {
			get taskMode(): string {
				throw new Error("Task mode accessed before initialization")
			},
		}
		expect(readTaskMode(loading)).toBeUndefined()
		expect(readTaskMode(undefined)).toBeUndefined()
		expect(readTaskMode({ taskMode: "ask" })).toBe("ask")
	})

	it("normalizes instance ids", () => {
		expect(generateZooRemoteInstanceId(1, "sess-1")).toBe("sess-1")
		expect(generateZooRemoteInstanceId(1, undefined)).toMatch(/^zoo-1-/)
	})
})

describe("isStaleAskResponse", () => {
	it.each([
		{ askResponse: "yesButtonClicked", askTs: 5, open: 5, stale: false },
		{ askResponse: "yesButtonClicked", askTs: 5, open: 9, stale: true },
		{ askResponse: "messageResponse", askTs: 5, open: 9, stale: true },
		{ askResponse: "yesButtonClicked", askTs: undefined, open: 9, stale: false },
		{ askResponse: "messageResponse", askTs: 5, open: undefined, stale: true },
		{ askResponse: "yesButtonClicked", askTs: 5, open: undefined, stale: true },
		{ askResponse: "yesButtonClicked", askTs: undefined, open: undefined, stale: false },
	])("is $stale for $askResponse to prompt $askTs when prompt $open is open", ({ open, stale, ...answer }) => {
		expect(isStaleAskResponse(answer, open)).toBe(stale)
	})
})

describe("waitingAsk and askTakingText", () => {
	const task = (ask: ClineAsk, pending = true) => ({
		hasPendingAsk: () => pending,
		lastMessageTs: 2,
		clineMessages: [
			{ ts: 1, ask: "tool" as const },
			{ ts: 2, ask: "followup" as const },
			{ ts: 2, ask },
			{ ts: 2 },
		],
	})

	it("finds the last prompt at the current timestamp, and only while one waits", () => {
		expect(waitingAsk(task("command"))).toBe("command")
		expect(waitingAsk(task("command", false))).toBeUndefined()
	})

	it("leaves out a prompt that reads only the button", () => {
		expect(askTakingText(task("command"))).toBe("command")
		expect(askTakingText(task("api_req_failed"))).toBeUndefined()
	})
})

describe("isOnProvider and assertOnProvider", () => {
	const { zooGateway, openrouter } = providerIdentifiers

	it.each([
		{ uses: zooGateway, required: zooGateway, passes: true },
		{ uses: openrouter, required: zooGateway, passes: false },
		{ uses: undefined, required: zooGateway, passes: true },
		{ uses: openrouter, required: undefined, passes: true },
	])("a profile on $uses passes when $required is required: $passes", ({ uses, required, passes }) => {
		expect(isOnProvider({ apiProvider: uses }, required)).toBe(passes)
		if (passes) expect(() => assertOnProvider(uses, required)).not.toThrow()
		else expect(() => assertOnProvider(uses, required)).toThrow("can only be resumed in the IDE")
	})
})
