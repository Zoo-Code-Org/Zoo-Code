import { render } from "ink-testing-library"
import { useRef } from "react"
import type { Mock } from "vitest"
import type { ExtensionMessage, WebviewMessage } from "@roo-code/types"

import { useCLIStore } from "../../store.js"
import { useUIStateStore } from "../../stores/uiStateStore.js"
import { createHistoryTrigger, type HistoryResult } from "../../components/autocomplete/triggers/HistoryTrigger.js"
import type { AutocompleteInputHandle } from "../../components/autocomplete/index.js"
import { useMessageHandlers } from "../useMessageHandlers.js"
import { usePickerHandlers } from "../usePickerHandlers.js"
import { useTaskSubmit } from "../useTaskSubmit.js"

// Harness state, captured once per test like the dispatch handle in the
// useMessageHandlers tests. A tree from a previous test stays mounted, so
// every test unmounts first: a late store update would otherwise make the
// stale harness overwrite these handles with its own refs.
type Refs = {
	seenMessageIds: React.MutableRefObject<Set<string>>
	finalizedReasoningIds: React.MutableRefObject<Set<string>>
}
let dispatch: ((msg: ExtensionMessage) => void) | undefined
let refs: Refs | undefined
let pickerSelect: ((item: unknown) => void) | undefined
let submit: ((text: string) => Promise<void>) | undefined
let sendToExtension: Mock<(msg: WebviewMessage) => void>
let mounted: ReturnType<typeof render> | undefined

function PickerHarness() {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const autocompleteRef = useRef<AutocompleteInputHandle<any>>(null)
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const followupAutocompleteRef = useRef<AutocompleteInputHandle<any>>(null)
	const { handleExtensionMessage, seenMessageIds, finalizedReasoningIds, firstTextMessageSkipped } =
		useMessageHandlers({ nonInteractive: false })
	const { handlePickerSelect } = usePickerHandlers({
		autocompleteRef,
		followupAutocompleteRef,
		sendToExtension,
		showInfo: vi.fn(),
		seenMessageIds,
		finalizedReasoningIds,
		firstTextMessageSkipped,
	})
	dispatch = handleExtensionMessage
	refs = { seenMessageIds, finalizedReasoningIds }
	pickerSelect = handlePickerSelect
	return null
}

function SubmitHarness() {
	const { handleExtensionMessage, seenMessageIds, finalizedReasoningIds, firstTextMessageSkipped } =
		useMessageHandlers({ nonInteractive: false })
	const { handleSubmit } = useTaskSubmit({
		sendToExtension,
		runTask: null,
		seenMessageIds,
		finalizedReasoningIds,
		firstTextMessageSkipped,
	})
	dispatch = handleExtensionMessage
	refs = { seenMessageIds, finalizedReasoningIds }
	submit = handleSubmit
	return null
}

const historyItem: HistoryResult = {
	key: "task-1",
	id: "task-1",
	task: "Restore the reasoning row",
	ts: Date.now() - 1000 * 60,
	mode: "code",
	status: "completed",
	workspace: "/projects/demo",
}

function sendReasoningFinal(ts: number, text: string) {
	dispatch!({
		type: "messageUpdated",
		clineMessage: { ts, type: "say", say: "reasoning", text, partial: false },
	})
}

describe("finalized reasoning ref clears at the task reset sites", () => {
	beforeEach(() => {
		mounted?.unmount()
		mounted = undefined
		useCLIStore.getState().reset()
		useUIStateStore.getState().setPickerState({
			activeTrigger: createHistoryTrigger({ getHistory: () => [] }),
			results: [],
			selectedIndex: 0,
			isOpen: false,
			isLoading: false,
			triggerInfo: null,
		})
		sendToExtension = vi.fn<(msg: WebviewMessage) => void>()
		refs = undefined
		dispatch = undefined
		pickerSelect = undefined
		submit = undefined
		// The store debounces partial updates on a timer; freeze it so no
		// flush leaks across tests.
		vi.useFakeTimers()
	})

	afterEach(() => {
		mounted?.unmount()
		mounted = undefined
		vi.useRealTimers()
	})

	it("clears the finalized ids on a history-picker task switch and the resumed replay re-lands", async () => {
		mounted = render(<PickerHarness />)
		expect(dispatch).toBeDefined()
		expect(pickerSelect).toBeDefined()

		sendReasoningFinal(5000, "done reasoning")
		expect(refs!.finalizedReasoningIds.current.has("5000")).toBe(true)
		expect(useCLIStore.getState().messages).toHaveLength(1)

		pickerSelect!(historyItem)
		await Promise.resolve()

		// The switch dropped the rows and cleared both ref sets, so the
		// replayed completion of the same id must land again: a retained
		// finalized mark would skip it and the resumed transcript would
		// miss the row.
		expect(sendToExtension).toHaveBeenCalledWith({ type: "showTaskWithId", text: "task-1" })
		expect(refs!.finalizedReasoningIds.current.size).toBe(0)
		expect(refs!.seenMessageIds.current.size).toBe(0)
		expect(useCLIStore.getState().messages).toHaveLength(0)

		sendReasoningFinal(5000, "done reasoning")
		const messages = useCLIStore.getState().messages
		expect(messages).toHaveLength(1)
		expect(messages[0]).toMatchObject({ id: "5000", role: "thinking", partial: false })
		expect(messages[0]?.content).toBe("done reasoning")
	})

	it("clears the finalized ids on the clear-task command and the replay re-lands", async () => {
		mounted = render(<SubmitHarness />)
		expect(dispatch).toBeDefined()
		expect(submit).toBeDefined()

		sendReasoningFinal(6000, "cleared task reasoning")
		expect(refs!.finalizedReasoningIds.current.has("6000")).toBe(true)

		await submit!("/new")
		await Promise.resolve()

		expect(sendToExtension).toHaveBeenCalledWith({ type: "clearTask" })
		expect(refs!.finalizedReasoningIds.current.size).toBe(0)
		expect(refs!.seenMessageIds.current.size).toBe(0)
		// The command dropped the rows too: the replay below must re-land
		// the row, not find it still stored.
		expect(useCLIStore.getState().messages).toHaveLength(0)

		sendReasoningFinal(6000, "cleared task reasoning")
		const messages = useCLIStore.getState().messages
		expect(messages).toHaveLength(1)
		expect(messages[0]?.content).toBe("cleared task reasoning")
	})
})
