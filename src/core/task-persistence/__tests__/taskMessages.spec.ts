import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import * as os from "os"
import * as path from "path"
import * as fs from "fs/promises"

import type { ClineMessage } from "@roo-code/types"

// Mocks (use hoisted to avoid initialization ordering issues)
const hoisted = vi.hoisted(() => ({
	safeWriteJsonMock: vi.fn().mockResolvedValue(undefined),
	readFileMock: vi.fn(),
}))
vi.mock("fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("fs/promises")>()),
	readFile: hoisted.readFileMock,
}))
vi.mock("../../../utils/safeWriteJson", () => ({
	safeWriteJson: hoisted.safeWriteJsonMock,
}))

// Import after mocks
import { saveTaskMessages, readTaskMessages } from "../taskMessages"
import { formatErrorDetail } from "../readFileWithMissingRetry"
import { setPersistenceTraceSink } from "../persistenceTrace"

let tmpBaseDir: string

beforeEach(async () => {
	hoisted.safeWriteJsonMock.mockClear()
	const actualFs = await vi.importActual<typeof import("fs/promises")>("fs/promises")
	hoisted.readFileMock.mockReset().mockImplementation(actualFs.readFile)
	// Create a unique, writable temp directory to act as globalStoragePath
	tmpBaseDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-"))
})

afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	setPersistenceTraceSink(undefined)
})

describe("taskMessages.saveTaskMessages", () => {
	beforeEach(() => {
		hoisted.safeWriteJsonMock.mockClear()
	})

	it("persists messages as-is", async () => {
		const messages: any[] = [
			{
				role: "assistant",
				content: "Hello",
				metadata: {
					other: "keep",
				},
			},
			{ role: "user", content: "Do thing" },
		]

		await saveTaskMessages({
			messages,
			taskId: "task-1",
			globalStoragePath: tmpBaseDir,
		})

		expect(hoisted.safeWriteJsonMock).toHaveBeenCalledTimes(1)
		const [, persisted] = hoisted.safeWriteJsonMock.mock.calls[0]
		expect(persisted).toEqual(messages)
		const options = hoisted.safeWriteJsonMock.mock.calls[0][2] as { merge?: unknown; trace?: unknown } | undefined
		expect(options?.merge).toBeUndefined()
		// The trace callback is always installed so restart logs can follow
		// the write stages.
		expect(options?.trace).toBeTypeOf("function")
	})

	it("persists messages without modification when no metadata", async () => {
		const messages: any[] = [
			{ role: "assistant", content: "Hi" },
			{ role: "user", content: "Yo" },
		]

		await saveTaskMessages({
			messages,
			taskId: "task-2",
			globalStoragePath: tmpBaseDir,
		})

		const [, persisted] = hoisted.safeWriteJsonMock.mock.calls[0]
		expect(persisted).toEqual(messages)
	})

	it("merges a pending approval and its feedback without dropping a concurrent entry", async () => {
		const proposal: ClineMessage = { type: "ask", ask: "tool", ts: 1, messageId: "ask", text: "proposal" }
		const feedback: ClineMessage = { type: "say", say: "user_feedback", ts: 3, messageId: "reply", text: "note" }
		const other: ClineMessage = { type: "say", say: "text", ts: 2, messageId: "extra", text: "parallel" }
		hoisted.safeWriteJsonMock.mockImplementationOnce(async (_path, data, options) =>
			options.merge([proposal, other], data),
		)
		const answered = { ...proposal, isAnswered: true }
		const saved = await saveTaskMessages({
			messages: [answered, feedback],
			taskId: "approval",
			globalStoragePath: tmpBaseDir,
			merge: true,
			approvalTarget: proposal,
		})
		expect(saved).toEqual([answered, other, feedback])
	})

	it.each([
		{ change: "removed", disk: [] },
		{ change: "replaced", disk: [{ messageId: "other" }] },
		{ change: "edited", disk: [{ text: "new proposal" }] },
		{ change: "answered", disk: [{ isAnswered: true }] },
		{ change: "ambiguous", disk: [{}, {}] },
	])("rejects a $change proposal at the locked merge", async ({ disk }) => {
		const proposal: ClineMessage = { type: "ask", ask: "tool", ts: 1, messageId: "ask", text: "proposal" }
		hoisted.safeWriteJsonMock.mockImplementationOnce(async (_path, data, options) =>
			options.merge(
				disk.map((fields) => ({ ...proposal, ...fields })),
				data,
			),
		)
		await expect(
			saveTaskMessages({
				messages: [{ ...proposal, isAnswered: true }],
				taskId: "approval",
				globalStoragePath: tmpBaseDir,
				merge: true,
				approvalTarget: proposal,
			}),
		).rejects.toThrow("no longer pending")
	})

	it("passes the history merge callback only when requested", async () => {
		const messages: ClineMessage[] = [{ ts: 2, type: "say", say: "text", text: "incoming" }]
		hoisted.safeWriteJsonMock.mockImplementationOnce(async (_path, data, options) =>
			options.merge([{ ts: 1, type: "say", say: "text", text: "disk" }], data),
		)
		const savedMessages = await saveTaskMessages({
			messages,
			taskId: "task-merge",
			globalStoragePath: tmpBaseDir,
			merge: true,
		})

		expect(hoisted.safeWriteJsonMock.mock.calls[0][2]?.merge).toBeTypeOf("function")
		expect(savedMessages).toEqual([
			expect.objectContaining({ ts: 1, text: "disk" }),
			expect.objectContaining({ ts: 2, text: "incoming" }),
		])
	})

	it("emits persistence trace events with the task ID for the write stages", async () => {
		const traceLines: string[] = []
		hoisted.safeWriteJsonMock.mockImplementationOnce(async (_path, _data, options) => {
			for (const stage of ["recover", "write-start", "backup-rename", "replacement-rename", "write-complete"]) {
				options.trace({ stage, detail: stage === "backup-rename" ? "eperm-fallback" : undefined })
			}
		})
		setPersistenceTraceSink((line) => traceLines.push(line))

		await saveTaskMessages({
			messages: [{ ts: 1, type: "say", say: "text", text: "traced" }],
			taskId: "task-trace",
			globalStoragePath: tmpBaseDir,
		})

		const events = traceLines.map(
			(line) => JSON.parse(line.replace("[persistence-trace] ", "")) as Record<string, unknown>,
		)
		expect(events.map((event) => event.stage)).toEqual([
			"ui-messages-recovery",
			"ui-messages-write-start",
			"ui-messages-backup-rename",
			"ui-messages-replacement-rename",
			"ui-messages-write-complete",
		])
		for (const event of events) {
			expect(event.taskId).toBe("task-trace")
			expect(event.pid).toBe(process.pid)
		}
		const backupRename = events.find((event) => event.stage === "ui-messages-backup-rename")
		expect(backupRename?.detail).toBe("eperm-fallback")
	})

	it("propagates a forced write failure without swallowing or replacing it", async () => {
		// Fault injection: simulate an interrupted/failed final write (e.g. the
		// extension host quitting mid-save or the disk refusing the write). The
		// save must reject with the original error so callers never treat the
		// messages as durably persisted, and the underlying code stays visible.
		const writeFailure = Object.assign(new Error("no space left on device"), { code: "ENOSPC" })
		hoisted.safeWriteJsonMock.mockRejectedValueOnce(writeFailure)

		await expect(
			saveTaskMessages({
				messages: [{ ts: 1, type: "say", say: "text", text: "unsaved" }],
				taskId: "task-write-failure",
				globalStoragePath: tmpBaseDir,
			}),
		).rejects.toBe(writeFailure)
	})
})

describe("taskMessages.readTaskMessages", () => {
	it("rejects invalid JSON without treating it as empty history", async () => {
		const taskId = "task-corrupt-json"
		// Manually create the task directory and write corrupted JSON
		const taskDir = path.join(tmpBaseDir, "tasks", taskId)
		await fs.mkdir(taskDir, { recursive: true })
		const filePath = path.join(taskDir, "ui_messages.json")
		await fs.writeFile(filePath, "{not valid json!!!", "utf8")

		await expect(readTaskMessages({ taskId, globalStoragePath: tmpBaseDir })).rejects.toMatchObject({
			kind: "invalid",
		})
	})

	it("rejects valid non-array JSON without treating it as empty history", async () => {
		const taskId = "task-non-array-json"
		const taskDir = path.join(tmpBaseDir, "tasks", taskId)
		await fs.mkdir(taskDir, { recursive: true })
		const filePath = path.join(taskDir, "ui_messages.json")
		await fs.writeFile(filePath, JSON.stringify("hello"), "utf8")

		await expect(readTaskMessages({ taskId, globalStoragePath: tmpBaseDir })).rejects.toMatchObject({
			kind: "invalid",
		})
	})

	it("distinguishes a missing history file from an empty history", async () => {
		await expect(readTaskMessages({ taskId: "task-missing", globalStoragePath: tmpBaseDir })).rejects.toMatchObject(
			{ kind: "not_found" },
		)
	})

	it("returns an explicitly persisted empty history", async () => {
		const taskId = "task-empty"
		const taskDir = path.join(tmpBaseDir, "tasks", taskId)
		await fs.mkdir(taskDir, { recursive: true })
		await fs.writeFile(path.join(taskDir, "ui_messages.json"), "[]", "utf8")

		await expect(readTaskMessages({ taskId, globalStoragePath: tmpBaseDir })).resolves.toEqual([])
	})

	it("retries one transient missing-file read after a jittered delay", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0)
		const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
		hoisted.readFileMock.mockRejectedValueOnce(missing).mockResolvedValueOnce("[]")

		await expect(readTaskMessages({ taskId: "task-retry", globalStoragePath: tmpBaseDir })).resolves.toEqual([])
		expect(hoisted.readFileMock).toHaveBeenCalledTimes(2)
	})

	it("throws with the underlying error code when the missing-file retry also fails", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0)
		const missing = Object.assign(new Error("missing"), { code: "ENOENT" })
		hoisted.readFileMock.mockRejectedValue(missing)

		const error = await readTaskMessages({ taskId: "task-still-missing", globalStoragePath: tmpBaseDir }).catch(
			(caught: unknown) => caught,
		)
		expect(error).toMatchObject({
			kind: "not_found",
			originalError: missing,
			message: expect.stringContaining("(code: ENOENT)"),
		})
		expect(hoisted.readFileMock).toHaveBeenCalledTimes(2)
	})

	it("does not retry non-ENOENT read failures and surfaces the underlying code", async () => {
		const denied = Object.assign(new Error("denied"), { code: "EACCES" })
		hoisted.readFileMock.mockRejectedValueOnce(denied)

		const error = await readTaskMessages({ taskId: "task-denied", globalStoragePath: tmpBaseDir }).catch(
			(caught: unknown) => caught,
		)
		expect(error).toMatchObject({ kind: "io_error" })
		expect((error as Error).message).toContain("(code: EACCES)")
		expect(hoisted.readFileMock).toHaveBeenCalledTimes(1)
	})

	it("surfaces the parse error detail for a torn (half-written) file", async () => {
		// Fault injection: a truncated/torn write leaves invalid JSON on disk.
		// The read error must identify the parse failure (not a missing file)
		// so a torn write is distinguishable from a late write in the logs.
		const taskId = "task-torn-write"
		const taskDir = path.join(tmpBaseDir, "tasks", taskId)
		await fs.mkdir(taskDir, { recursive: true })
		await fs.writeFile(path.join(taskDir, "ui_messages.json"), '[{"ts":1,"type":"sa', "utf8")

		const error = await readTaskMessages({ taskId, globalStoragePath: tmpBaseDir }).catch(
			(caught: unknown) => caught,
		)
		expect(error).toMatchObject({ kind: "invalid" })
		expect((error as Error).message).toContain("SyntaxError")
	})
})

describe("readFileWithMissingRetry formatErrorDetail", () => {
	it("prefers the filesystem error code when present", () => {
		expect(formatErrorDetail(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(" (code: ENOENT)")
	})

	it("falls back to the error name and message", () => {
		expect(formatErrorDetail(new SyntaxError("Unexpected end of JSON input"))).toBe(
			" (SyntaxError: Unexpected end of JSON input)",
		)
	})

	it("stringifies non-error causes", () => {
		expect(formatErrorDetail("boom")).toBe(" (boom)")
	})
})
