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

	it("copies the last assistant response and toasts success on Ctrl+O", async () => {
		useCLIStore.setState({
			messages: [msg("assistant", "first answer"), msg("tool", "out"), msg("assistant", "final answer")],
		})
		mockCopy.mockResolvedValue(true)

		await pressCtrlO(createOptions())

		expect(mockCopy).toHaveBeenCalledTimes(1)
		expect(mockCopy).toHaveBeenCalledWith("final answer")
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

	it("toasts an error when the clipboard write fails", async () => {
		useCLIStore.setState({ messages: [msg("assistant", "the answer")] })
		mockCopy.mockResolvedValue(false)

		await pressCtrlO(createOptions())

		expect(mockCopy).toHaveBeenCalledWith("the answer")
		const toasts = useToastStore.getState().toasts
		expect(toasts).toHaveLength(1)
		expect(toasts[0]).toMatchObject({ type: "error" })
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
