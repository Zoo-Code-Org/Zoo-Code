import type { MessageRole, TUIMessage } from "../../types.js"

import { copyLastAssistantResponse, getLastAssistantText } from "../messages.js"

let idCounter = 0

function msg(role: MessageRole, content: string, extra: Partial<TUIMessage> = {}): TUIMessage {
	idCounter += 1
	return {
		id: `msg-${idCounter}`,
		role,
		content,
		...extra,
	} satisfies TUIMessage
}

describe("getLastAssistantText", () => {
	it("returns the last assistant text when trailing tool and user messages follow", () => {
		const messages = [
			msg("assistant", "first answer"),
			msg("user", "thanks"),
			msg("tool", "tool output"),
			msg("assistant", "final answer"),
			msg("tool", "trailing tool output"),
		]
		expect(getLastAssistantText(messages)).toBe("final answer")
	})

	it("returns the only assistant text when it is the first message", () => {
		const messages = [msg("assistant", "the answer"), msg("user", "ok")]
		expect(getLastAssistantText(messages)).toBe("the answer")
	})

	it.each(["", "   \n\t  "])("skips an assistant message with empty content %p", (empty) => {
		const messages = [msg("assistant", "real answer"), msg("assistant", empty), msg("user", "go on")]
		expect(getLastAssistantText(messages)).toBe("real answer")
	})

	it("returns null when there is no assistant message", () => {
		const messages = [msg("user", "hello"), msg("tool", "output")]
		expect(getLastAssistantText(messages)).toBeNull()
	})

	it("returns null for an empty transcript", () => {
		expect(getLastAssistantText([])).toBeNull()
	})

	it("reads the content field, not tool output or display fields", () => {
		const messages = [
			msg("assistant", "the answer"),
			msg("tool", "never this", { toolDisplayOutput: "tool display output" }),
		]
		expect(getLastAssistantText(messages)).toBe("the answer")
	})
})

/** A promise the test settles by hand, to observe the caller while the write is pending. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((res) => {
		resolve = res
	})
	return { promise, resolve }
}

describe("copyLastAssistantResponse", () => {
	it.each([
		["success toast", true, "success", "opied"],
		["error toast", false, "error", "ailed"],
	] as const)("informs with a %s only after the clipboard write settles", async (_name, copied, type, fragment) => {
		const notify = vi.fn()
		const write = deferred<boolean>()
		const copy = vi.fn().mockReturnValue(write.promise)
		const messages = [msg("assistant", "the answer")]

		const pending = copyLastAssistantResponse(messages, copy, notify)
		await Promise.resolve()

		// The write is pending: the exact text reached the clipboard call and no outcome toast exists.
		expect(copy).toHaveBeenCalledTimes(1)
		expect(copy).toHaveBeenCalledWith("the answer")
		expect(notify).not.toHaveBeenCalled()

		write.resolve(copied)
		await pending

		expect(notify).toHaveBeenCalledTimes(1)
		expect(notify).toHaveBeenCalledWith(expect.stringContaining(fragment), type)
	})

	it("informs with an info toast and never writes when no assistant response exists", async () => {
		const notify = vi.fn()
		const copy = vi.fn()
		const messages = [msg("user", "hello"), msg("tool", "output")]

		await copyLastAssistantResponse(messages, copy, notify)

		expect(copy).not.toHaveBeenCalled()
		expect(notify).toHaveBeenCalledTimes(1)
		expect(notify).toHaveBeenCalledWith(expect.any(String), "info")
	})
})
