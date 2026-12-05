import { render } from "ink-testing-library"

import type { MessageRole, TUIMessage } from "@/ui/types.js"
import { useCLIStore } from "../../store.js"
import { useToastStore } from "../useToast.js"
import { useGlobalInput } from "../useGlobalInput.js"
import type { UseGlobalInputOptions } from "../useGlobalInput.js"

import { copyTextToClipboard } from "@/lib/utils/clipboard.js"

vi.mock("@/lib/utils/clipboard.js", () => ({
	copyTextToClipboard: vi.fn(),
}))

const mockCopy = vi.mocked(copyTextToClipboard)

let idCounter = 0

function msg(role: MessageRole, content: string): TUIMessage {
	idCounter += 1
	return {
		id: `msg-${idCounter}`,
		role,
		content,
	} satisfies TUIMessage
}

function createOptions(overrides: Partial<UseGlobalInputOptions> = {}): UseGlobalInputOptions {
	return {
		canToggleFocus: false,
		isScrollAreaActive: false,
		pickerIsOpen: false,
		availableModes: [],
		currentMode: null,
		mode: "code",
		sendToExtension: null,
		showInfo: vi.fn(),
		showToast: (message, type) => useToastStore.getState().addToast(message, type),
		exit: () => {},
		cleanup: async () => {},
		toggleFocus: () => {},
		closePicker: () => {},
		...overrides,
	}
}

function Harness(options: UseGlobalInputOptions): null {
	useGlobalInput(options)
	return null
}

const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 50))

/** A promise the test settles by hand, to observe the hook while the write is pending. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((res) => {
		resolve = res
	})
	return { promise, resolve }
}

async function pressCtrlO(options: UseGlobalInputOptions): Promise<void> {
	const { stdin, unmount } = render(<Harness {...options} />)
	stdin.write("\x0f")
	await flush()
	await flush()
	unmount()
}

describe("useGlobalInput ctrl-o copy last response", () => {
	beforeEach(() => {
		useCLIStore.setState({ messages: [], isLoading: false, currentTodos: [] })
		useToastStore.setState({ toasts: [] })
		mockCopy.mockReset()
	})

	it("copies the last assistant response and toasts success only after the write settles", async () => {
		useCLIStore.setState({
			messages: [msg("assistant", "first answer"), msg("tool", "out"), msg("assistant", "final answer")],
		})
		const write = deferred<boolean>()
		mockCopy.mockReturnValue(write.promise)

		const { stdin, unmount } = render(<Harness {...createOptions()} />)
		stdin.write("\x0f")
		await flush()

		// The write is pending: the exact text reached the clipboard call and no outcome toast exists.
		expect(mockCopy).toHaveBeenCalledTimes(1)
		expect(mockCopy).toHaveBeenCalledWith("final answer")
		expect(useToastStore.getState().toasts).toHaveLength(0)

		write.resolve(true)
		await flush()
		unmount()

		const toasts = useToastStore.getState().toasts
		expect(toasts).toHaveLength(1)
		expect(toasts[0]).toMatchObject({ type: "success", message: expect.stringContaining("opied") })
	})

	it("never writes the clipboard and toasts info when no assistant response exists", async () => {
		useCLIStore.setState({ messages: [msg("user", "hello"), msg("tool", "output")] })

		await pressCtrlO(createOptions())

		expect(mockCopy).not.toHaveBeenCalled()
		const toasts = useToastStore.getState().toasts
		expect(toasts).toHaveLength(1)
		expect(toasts[0]).toMatchObject({ type: "info" })
	})

	it("toasts an error only after the clipboard write settles", async () => {
		useCLIStore.setState({ messages: [msg("assistant", "the answer")] })
		const write = deferred<boolean>()
		mockCopy.mockReturnValue(write.promise)

		const { stdin, unmount } = render(<Harness {...createOptions()} />)
		stdin.write("\x0f")
		await flush()

		expect(mockCopy).toHaveBeenCalledWith("the answer")
		expect(useToastStore.getState().toasts).toHaveLength(0)

		write.resolve(false)
		await flush()
		unmount()

		const toasts = useToastStore.getState().toasts
		expect(toasts).toHaveLength(1)
		expect(toasts[0]).toMatchObject({ type: "error" })
	})

	it("queues a second Ctrl+O during a pending write, so the newest capture lands last", async () => {
		useCLIStore.setState({ messages: [msg("assistant", "first answer")] })
		const first = deferred<boolean>()
		const second = deferred<boolean>()
		mockCopy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

		const { stdin, unmount } = render(<Harness {...createOptions()} />)
		stdin.write("\x0f")
		await flush()
		expect(mockCopy).toHaveBeenCalledTimes(1)
		expect(mockCopy).toHaveBeenCalledWith("first answer")

		// The transcript grows, then the user presses again while the first write is pending.
		useCLIStore.setState({ messages: [msg("assistant", "first answer"), msg("assistant", "second answer")] })
		await flush()
		stdin.write("\x0f")
		await flush()

		// The second activation waits for the first write; an independent write could settle first
		// and let the older capture overwrite the newer one (CliCopyLastResponse Race cfg).
		expect(mockCopy).toHaveBeenCalledTimes(1)

		first.resolve(true)
		await flush()
		await flush()
		expect(mockCopy).toHaveBeenCalledTimes(2)
		expect(mockCopy).toHaveBeenLastCalledWith("second answer")

		second.resolve(true)
		await flush()
		unmount()

		expect(useToastStore.getState().toasts).toHaveLength(1)
		expect(useToastStore.getState().toasts[0]).toMatchObject({ type: "success" })
	})

	it("does nothing on a plain 'o' key press", async () => {
		useCLIStore.setState({ messages: [msg("assistant", "the answer")] })

		const { stdin, unmount } = render(<Harness {...createOptions()} />)
		stdin.write("o")
		await flush()
		await flush()
		unmount()

		expect(mockCopy).not.toHaveBeenCalled()
		expect(useToastStore.getState().toasts).toHaveLength(0)
	})
})
