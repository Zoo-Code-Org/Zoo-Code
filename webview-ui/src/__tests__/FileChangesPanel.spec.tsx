import React from "react"
import { act } from "@testing-library/react"
import * as diff from "diff"
import { fireEvent, render, screen, within } from "@/utils/test-utils"
import type { ClineMessage } from "@roo-code/types"
import { TranslationProvider } from "@/i18n/__mocks__/TranslationContext"
import FileChangesPanel from "../components/chat/FileChangesPanel"

const mockPostMessage = vi.fn()

vi.mock("diff", async (importOriginal) => {
	const actual = await importOriginal<typeof import("diff")>()
	return { ...actual, createTwoFilesPatch: vi.fn(actual.createTwoFilesPatch) }
})

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: (...args: unknown[]) => mockPostMessage(...args),
	},
}))

// Mock i18n to return readable header with count
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({
		t: (key: string, opts?: { count?: number }) => {
			if (key === "chat:fileChangesInConversation.header" && opts?.count != null) {
				return `${opts.count} file(s) changed in this conversation`
			}
			return key
		},
	}),
}))

// Lightweight mock so we don't pull in CodeBlock/DiffView
vi.mock("@src/components/common/CodeAccordion", () => ({
	default: ({
		path,
		code,
		isExpanded,
		diffStats,
		onToggleExpand,
	}: {
		path?: string
		code?: string
		isExpanded: boolean
		diffStats?: { added: number; removed: number }
		onToggleExpand: () => void
	}) => (
		<div data-testid="code-accordian">
			<span data-testid="accordian-path">{path}</span>
			<pre data-testid="accordian-code">{code}</pre>
			{diffStats && (
				<span data-testid="row-stats">
					+{diffStats.added} -{diffStats.removed}
				</span>
			)}
			<button type="button" onClick={onToggleExpand} data-testid="accordian-toggle">
				{isExpanded ? "expanded" : "collapsed"}
			</button>
		</div>
	),
}))

function createFileEditMessage(
	path: string,
	diff: string,
	diffStats?: { added: number; removed: number },
): ClineMessage {
	return {
		type: "ask",
		ask: "tool",
		ts: Date.now(),
		partial: false,
		isAnswered: true,
		text: JSON.stringify({
			tool: "appliedDiff",
			path,
			diff,
			...(diffStats && { diffStats }),
		}),
	}
}

function renderPanel(messages: ClineMessage[] | undefined, taskId?: string) {
	return render(
		<TranslationProvider>
			<FileChangesPanel clineMessages={messages} taskId={taskId} />
		</TranslationProvider>,
	)
}

describe("FileChangesPanel", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("renders nothing when clineMessages is undefined", () => {
		const { container } = renderPanel(undefined)
		expect(container.firstChild).toBeNull()
	})

	it("renders nothing when clineMessages is empty", () => {
		const { container } = renderPanel([])
		expect(container.firstChild).toBeNull()
	})

	it("keeps an expanded file row open when streaming replaces the message array", () => {
		const edit = createFileEditMessage("src/example.ts", "+first")
		const { rerender } = renderPanel([edit], "task-1")
		fireEvent.click(screen.getByRole("button", { name: /1 file/ }))
		fireEvent.click(screen.getByTestId("accordian-toggle"))
		expect(screen.getByTestId("accordian-toggle")).toHaveTextContent("expanded")

		rerender(
			<TranslationProvider>
				<FileChangesPanel
					clineMessages={[
						edit,
						{ type: "say", say: "text", ts: edit.ts + 1, text: "streaming", partial: true },
					]}
					taskId="task-1"
				/>
			</TranslationProvider>,
		)

		expect(screen.getByTestId("accordian-toggle")).toHaveTextContent("expanded")
	})

	it("renders nothing when there are no file-edit messages", () => {
		const messages: ClineMessage[] = [
			{
				type: "say",
				say: "text",
				ts: Date.now(),
				partial: false,
				text: "hello",
			},
			{
				type: "ask",
				ask: "tool",
				ts: Date.now(),
				partial: false,
				text: JSON.stringify({ tool: "read_file", path: "x.ts" }),
			},
		]
		const { container } = renderPanel(messages)
		expect(container.firstChild).toBeNull()
	})

	it("renders nothing when file-edit ask tool is not approved (isAnswered false or missing)", () => {
		const messages: ClineMessage[] = [
			{
				type: "ask",
				ask: "tool",
				ts: Date.now(),
				partial: false,
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "src/foo.ts",
					diff: "+line",
				}),
			},
		]
		const { container } = renderPanel(messages)
		expect(container.firstChild).toBeNull()
	})

	it("renders panel with header when there is one file edit", () => {
		const messages = [createFileEditMessage("src/foo.ts", "@@ -1 +1 @@\n+line")]
		renderPanel(messages)

		expect(screen.getByText("1 file(s) changed in this conversation")).toBeInTheDocument()
		// Expand panel so file row is in DOM (CollapsibleContent may not render when closed in some setups)
		fireEvent.click(screen.getByText("1 file(s) changed in this conversation").closest("button")!)
		expect(screen.getByTestId("accordian-path")).toHaveTextContent("src/foo.ts")
	})

	it("renders one row per unique path when multiple files edited", () => {
		const messages = [createFileEditMessage("src/a.ts", "diff a"), createFileEditMessage("src/b.ts", "diff b")]
		renderPanel(messages)

		expect(screen.getByText("2 file(s) changed in this conversation")).toBeInTheDocument()
		// Expand panel so file rows are rendered
		fireEvent.click(screen.getByText("2 file(s) changed in this conversation").closest("button")!)
		const paths = screen.getAllByTestId("accordian-path")
		expect(paths).toHaveLength(2)
		expect(paths.map((el) => el.textContent)).toEqual(expect.arrayContaining(["src/a.ts", "src/b.ts"]))
	})

	it("keeps a long expanded file list in a keyboard-scrollable region", () => {
		const messages = Array.from({ length: 40 }, (_, index) =>
			createFileEditMessage(`src/file-${index}.ts`, `diff ${index}`),
		)
		renderPanel(messages)
		fireEvent.click(screen.getByText("40 file(s) changed in this conversation").closest("button")!)

		const list = screen.getByTestId("file-changes-list")
		expect(list).toHaveClass("max-h-[40vh]", "overflow-y-auto")
		expect(list).toHaveAttribute("tabindex", "0")
		expect(screen.getAllByTestId("accordian-path")).toHaveLength(40)
		expect(screen.getByText("40 file(s) changed in this conversation")).toBeVisible()
	})

	it("collapsed by default: panel trigger shows chevron and expanding reveals file rows", () => {
		const messages = [createFileEditMessage("src/foo.ts", "diff")]
		renderPanel(messages)

		// Header visible
		const headerText = screen.getByText("1 file(s) changed in this conversation")
		expect(headerText).toBeInTheDocument()
		// Trigger is the button that contains the header text
		const trigger = headerText.closest("button")
		expect(trigger).toBeInTheDocument()

		// Expand panel
		fireEvent.click(trigger!)
		expect(screen.getByTestId("accordian-path")).toHaveTextContent("src/foo.ts")
	})

	it("toggling a file row expand calls onToggleExpand", () => {
		const messages = [createFileEditMessage("src/foo.ts", "diff")]
		renderPanel(messages)

		// Expand panel first so the file row is rendered
		const headerText = screen.getByText("1 file(s) changed in this conversation")
		fireEvent.click(headerText.closest("button")!)

		const accordianToggle = screen.getByTestId("accordian-toggle")
		expect(accordianToggle).toHaveTextContent("collapsed")
		fireEvent.click(accordianToggle)
		expect(accordianToggle).toHaveTextContent("expanded")
	})

	it("adds and removes lines per file across all edits", () => {
		renderPanel([
			createFileEditMessage("./src/foo.ts", "+first", { added: 4, removed: 1 }),
			createFileEditMessage("src/foo.ts", "+second", { added: 2, removed: 3 }),
			createFileEditMessage("src/bar.ts", "-third", { added: 1, removed: 8 }),
		])
		fireEvent.click(screen.getByRole("button", { name: /2 file/ }))
		const [foo, bar] = screen.getAllByTestId("code-accordian")
		expect(within(foo).getByTestId("accordian-path")).toHaveTextContent("src/foo.ts")
		expect(within(foo).getByTestId("row-stats")).toHaveTextContent("+6 -4")
		expect(within(bar).getByTestId("accordian-path")).toHaveTextContent("src/bar.ts")
		expect(within(bar).getByTestId("row-stats")).toHaveTextContent("+1 -8")
	})

	it("hides aggregate stats when no diffStats are present", () => {
		const messages = [createFileEditMessage("src/a.ts", "diff a"), createFileEditMessage("src/b.ts", "diff b")]
		renderPanel(messages)

		expect(screen.queryByTestId("total-added")).not.toBeInTheDocument()
		expect(screen.queryByTestId("total-removed")).not.toBeInTheDocument()
	})

	it("shows aggregated + and - totals in the header when diffStats are present", () => {
		const messages = [
			createFileEditMessage("src/a.ts", "diff a", { added: 3, removed: 1 }),
			createFileEditMessage("src/b.ts", "diff b", { added: 2, removed: 5 }),
		]
		renderPanel(messages)

		expect(screen.getByTestId("total-added")).toHaveTextContent("+5")
		expect(screen.getByTestId("total-removed")).toHaveTextContent("-6")
	})
	describe("original content omitted by the extension", () => {
		const TS = 1234

		function createEditWithOriginal(payload: Record<string, unknown>): ClineMessage {
			return {
				type: "ask",
				ask: "tool",
				ts: TS,
				partial: false,
				isAnswered: true,
				text: JSON.stringify({
					tool: "appliedDiff",
					path: "src/foo.ts",
					diff: "the recorded diff",
					...payload,
				}),
			}
		}

		function expandRow() {
			fireEvent.click(screen.getByText("1 file(s) changed in this conversation").closest("button")!)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
		}

		function respond(message: import("@roo-code/types").ExtensionMessage) {
			const filePath = message.fileContent?.path
			if (filePath && message.requestId === undefined) {
				const request = requestsOfType("readFileContent").findLast((item) => item.text === filePath)
				if (!request) throw new Error("No file request for " + filePath)
				message = { ...message, requestId: request.requestId }
			}
			act(() => {
				window.dispatchEvent(new MessageEvent("message", { data: message }))
			})
		}

		const requestsOfType = (type: string) =>
			mockPostMessage.mock.calls.map(([m]) => m).filter((m: { type: string }) => m.type === type)

		it("requests nothing until a row is expanded, then asks for the final and the original content", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			fireEvent.click(screen.getByText("1 file(s) changed in this conversation").closest("button")!)

			expect(mockPostMessage).not.toHaveBeenCalled()

			fireEvent.click(screen.getByTestId("accordian-toggle"))

			expect(requestsOfType("readFileContent")).toEqual([
				expect.objectContaining({ type: "readFileContent", text: "src/foo.ts", requestId: expect.any(String) }),
			])
			expect(requestsOfType("readOriginalContent")).toEqual([
				{ type: "readOriginalContent", messageTs: TS, messageId: undefined, taskId: undefined },
			])
		})

		it("keeps an empty inline original (new file) without requesting it", () => {
			renderPanel([createEditWithOriginal({ tool: "newFileCreated", originalContent: "" })])
			expandRow()

			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })

			expect(requestsOfType("readOriginalContent")).toEqual([])
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new line")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("the recorded diff")
		})

		it("shows the merged diff once both the original and the final content arrive", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			expandRow()

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")

			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")

			respond({ type: "originalContent", originalContentInfo: { ts: TS, content: "old line\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new line")
		})

		it.each([false, true])("refreshes an expanded file when another edit arrives (pending=%s)", (pending) => {
			const first = createEditWithOriginal({ originalContent: "old line\n" })
			const next = { ...createFileEditMessage("src/foo.ts", "second edit"), messageId: "next-edit" }
			const { rerender } = renderPanel([first], "task-1")
			expandRow()
			const reply = (content: string) =>
				respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content } })
			if (!pending) reply("stale line\n")

			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[first, next]} taskId="task-1" />
				</TranslationProvider>,
			)
			expect(screen.getByTestId("accordian-toggle")).toHaveTextContent("expanded")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("stale line")
			if (pending) {
				expect(requestsOfType("readFileContent")).toHaveLength(1)
				reply("stale line\n")
			}
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("stale line")
			reply("current line\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+current line")
			expect(requestsOfType("readFileContent")).toHaveLength(2)
		})

		it("keeps the current file across an unrelated API request and reloads when reopening the row", () => {
			const edit = createEditWithOriginal({ originalContent: "original\n" })
			const { rerender } = renderPanel([edit], "task-1")
			expandRow()
			const reply = (content: string | null) =>
				respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content } })
			reply("before write\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+before write")
			const request: ClineMessage = { type: "say", say: "api_req_started", ts: TS + 1 }
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[edit, request]} taskId="task-1" />
				</TranslationProvider>,
			)
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+before write")
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			reply("")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-original")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("the recorded diff")
		})

		it.each([false, true])("refreshes after the write with no next API turn (pending=%s)", (pending) => {
			const edit = createEditWithOriginal({ originalContent: "original\n" })
			renderPanel([edit], "task-1")
			expandRow()
			const reply = (content: string) =>
				respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content } })
			if (!pending) reply("before write\n")
			respond({ type: "fileEditCommitted", fileEdit: { path: "src/foo.ts", taskId: "other-task" } })
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			respond({ type: "fileEditCommitted", fileEdit: { path: "src/foo.ts", taskId: "task-1" } })
			if (pending) {
				expect(requestsOfType("readFileContent")).toHaveLength(1)
				reply("before write\n")
			}
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("before write")
			reply("after write\n")
			expect(screen.getByTestId("accordian-toggle")).toHaveTextContent("expanded")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+after write")
		})

		it("normalizes only the leading relative path prefix", () => {
			const plain = createEditWithOriginal({ path: "./src/foo.ts", originalContent: "foo\n" })
			const internalParent = createEditWithOriginal({ path: "src/../bar.ts", originalContent: "bar\n" })
			renderPanel([plain, { ...internalParent, ts: TS + 1 }], "task-1")

			fireEvent.click(screen.getByRole("button", { name: /2 file/ }))
			expect(screen.getAllByTestId("accordian-path").map((item) => item.textContent)).toEqual([
				"src/foo.ts",
				"src/../bar.ts",
			])
			for (const row of screen.getAllByTestId("accordian-toggle")) fireEvent.click(row)
			expect(requestsOfType("readFileContent")).toEqual([
				expect.objectContaining({
					type: "readFileContent",
					text: "src/foo.ts",
					taskId: "task-1",
					requestId: expect.any(String),
				}),
				expect.objectContaining({
					type: "readFileContent",
					text: "src/../bar.ts",
					taskId: "task-1",
					requestId: expect.any(String),
				}),
			])
		})

		it("groups equivalent paths and reads a single live diff for the file", () => {
			const first = createEditWithOriginal({ path: "./src/foo.ts", originalContent: "earliest\n" })
			const next = createEditWithOriginal({ path: "src/foo.ts", originalContent: "intermediate\n" })
			renderPanel([first, { ...next, ts: TS + 1 }], "task-1")

			expandRow()
			expect(screen.getAllByTestId("code-accordian")).toHaveLength(1)
			expect(requestsOfType("readFileContent")).toEqual([
				expect.objectContaining({
					type: "readFileContent",
					text: "src/foo.ts",
					taskId: "task-1",
					requestId: expect.any(String),
				}),
			])
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "latest\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-earliest")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+latest")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
		})

		it("reuses an expanded diff across renders and stops building it when the panel closes", () => {
			const edit = createEditWithOriginal({ originalContent: "original\n" })
			const patch = vi.mocked(diff.createTwoFilesPatch)
			try {
				const { rerender } = renderPanel([edit], "task-1")
				expandRow()
				respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "latest\n" } })
				expect(patch).toHaveBeenCalledTimes(1)
				expect(screen.getByTestId("accordian-code")).toHaveTextContent("+latest")
				const update: ClineMessage = { type: "say", say: "text", ts: TS + 1, partial: true, text: "thinking" }
				rerender(
					<TranslationProvider>
						<FileChangesPanel clineMessages={[edit, update]} taskId="task-1" />
					</TranslationProvider>,
				)
				expect(patch).toHaveBeenCalledTimes(1)
				expect(screen.getByTestId("accordian-code")).toHaveTextContent("+latest")
				const panel = screen.getByRole("button", { name: /1 file/ })
				fireEvent.click(panel)
				rerender(
					<TranslationProvider>
						<FileChangesPanel
							clineMessages={[edit, { ...update, text: "still thinking" }]}
							taskId="task-1"
						/>
					</TranslationProvider>,
				)
				expect(patch).toHaveBeenCalledTimes(1)
				fireEvent.click(panel)
				expect(requestsOfType("readFileContent")).toHaveLength(2)
				expect(patch).toHaveBeenCalledTimes(1)
				respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "reopened\n" } })
				expect(screen.getByTestId("accordian-code")).toHaveTextContent("+reopened")
				expect(patch).toHaveBeenCalledTimes(2)
			} finally {
				patch.mockClear()
			}
		})

		it("keeps the recorded diff after a null file reply without retrying immediately", () => {
			renderPanel([createEditWithOriginal({ originalContent: "original\n" })])
			expandRow()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: null } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
		})

		it("reads for the new task without waiting for the old task's reply", () => {
			const messages = [createEditWithOriginal({ originalContent: "original\n" })]
			const { rerender } = renderPanel(messages, "task-A")
			expandRow()
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={messages} taskId="task-B" />
				</TranslationProvider>,
			)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			const oldId = requestsOfType("readFileContent")[0].requestId
			respond({
				type: "fileContent",
				requestId: oldId,
				fileContent: { path: "src/foo.ts", content: "old task\n" },
			})
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("old task")
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new task\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new task")
		})

		it("does not consume a pending same-path read when an unmounted panel's reply arrives", () => {
			const messages = [createEditWithOriginal({ originalContent: "original\n" })]
			const first = renderPanel(messages, "task-A")
			expandRow()
			const oldId = requestsOfType("readFileContent")[0].requestId
			first.unmount()

			renderPanel(messages, "task-B")
			expandRow()
			const newId = requestsOfType("readFileContent")[1].requestId
			expect(newId).not.toBe(oldId)
			respond({
				type: "fileContent",
				requestId: oldId,
				fileContent: { path: "src/foo.ts", content: "old task\n" },
			})
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("old task")
			respond({
				type: "fileContent",
				requestId: newId,
				fileContent: { path: "src/foo.ts", content: "new task\n" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new task")
			expect(requestsOfType("readFileContent")).toHaveLength(2)
		})

		it("keeps the recorded diff when the original cannot be loaded", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			expandRow()

			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			respond({ type: "originalContent", originalContentInfo: { ts: TS, content: null } })

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(requestsOfType("readOriginalContent")).toHaveLength(1)
		})

		it("does not request the original when it is already inline", () => {
			renderPanel([createEditWithOriginal({ originalContent: "old line\n" })])
			expandRow()

			expect(requestsOfType("readOriginalContent")).toHaveLength(0)

			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new line")
		})

		it("requests nothing for an edit that has no original", () => {
			renderPanel([createEditWithOriginal({})])
			expandRow()

			expect(mockPostMessage).not.toHaveBeenCalled()
		})

		it("requests and matches originals by messageId when messages share a ts", () => {
			const edit = (path: string, messageId: string): ClineMessage => ({
				...createEditWithOriginal({ path, originalContentLength: 5000 }),
				messageId,
			})
			renderPanel([edit("src/a.ts", "id-a"), edit("src/b.ts", "id-b")], "task-1")
			fireEvent.click(screen.getByText("2 file(s) changed in this conversation").closest("button")!)
			screen.getAllByTestId("accordian-toggle").forEach((toggle) => fireEvent.click(toggle))

			expect(requestsOfType("readOriginalContent")).toEqual([
				{ type: "readOriginalContent", messageTs: TS, messageId: "id-a", taskId: "task-1" },
				{ type: "readOriginalContent", messageTs: TS, messageId: "id-b", taskId: "task-1" },
			])

			respond({ type: "fileContent", fileContent: { path: "src/a.ts", content: "new a\n" } })
			respond({ type: "fileContent", fileContent: { path: "src/b.ts", content: "new b\n" } })
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, messageId: "id-b", taskId: "task-1", content: "old b\n" },
			})

			const [a, b] = screen.getAllByTestId("accordian-code")
			expect(a).toHaveTextContent("the recorded diff")
			expect(b).toHaveTextContent("-old b")
		})

		it("requests the original again when the task id arrives after a request is already pending", () => {
			const messages = [createEditWithOriginal({ originalContentLength: 5000 })]
			const { rerender } = renderPanel(messages)
			expandRow()
			expect(requestsOfType("readOriginalContent")).toHaveLength(1)

			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={messages} taskId="task-1" />
				</TranslationProvider>,
			)
			fireEvent.click(screen.getByTestId("accordian-toggle"))

			const requests = requestsOfType("readOriginalContent")
			expect(requests).toHaveLength(2)
			expect(requests[1]).toMatchObject({ taskId: "task-1" })
		})

		it("discards an old final read after switching A -> B -> A and keeps the original request", () => {
			const messages = [createEditWithOriginal({ originalContentLength: 5000 })]
			const panel = (taskId: string) => (
				<TranslationProvider>
					<FileChangesPanel clineMessages={messages} taskId={taskId} />
				</TranslationProvider>
			)
			const { rerender } = renderPanel(messages, "task-A")
			expandRow()
			expect(requestsOfType("readOriginalContent")).toHaveLength(1)

			rerender(panel("task-B"))
			rerender(panel("task-A"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))

			expect(requestsOfType("readOriginalContent").filter((m) => m.taskId === "task-A")).toHaveLength(1)

			expect(requestsOfType("readFileContent")).toHaveLength(2)
			const oldId = requestsOfType("readFileContent")[0].requestId
			respond({
				type: "fileContent",
				requestId: oldId,
				fileContent: { path: "src/foo.ts", content: "stale final line\n" },
			})
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-A", content: "old line\n" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("stale final line")
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "current final line\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+current final line")
		})

		it("requests again after a response that arrived for a task that is no longer current", () => {
			const messages = [createEditWithOriginal({ originalContentLength: 5000 })]
			const panel = (taskId: string) => (
				<TranslationProvider>
					<FileChangesPanel clineMessages={messages} taskId={taskId} />
				</TranslationProvider>
			)
			const { rerender } = renderPanel(messages, "task-A")
			expandRow()

			rerender(panel("task-B"))
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-A", content: "old line\n" },
			})
			rerender(panel("task-A"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))

			expect(requestsOfType("readOriginalContent").filter((m) => m.taskId === "task-A")).toHaveLength(2)
		})

		it("does not request for rows expanded under the previous task when the task id changes", () => {
			const messages = [createEditWithOriginal({ originalContentLength: 5000 })]
			const { rerender } = renderPanel(messages, "task-A")
			expandRow()
			mockPostMessage.mockClear()

			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={messages} taskId="task-B" />
				</TranslationProvider>,
			)

			expect(mockPostMessage).not.toHaveBeenCalled()
		})

		it("keeps a loaded original when the messages are replaced by an update of the same task", () => {
			const first = [createEditWithOriginal({ originalContentLength: 5000 })]
			const { rerender } = renderPanel(first, "task-A")
			expandRow()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-A", content: "old line\n" },
			})
			expect(requestsOfType("readOriginalContent")).toHaveLength(1)

			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[...first]} taskId="task-A" />
				</TranslationProvider>,
			)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })

			expect(requestsOfType("readOriginalContent")).toHaveLength(1)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
		})

		it("ignores an original answered for a different task", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })], "task-1")
			expandRow()

			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-2", content: "old line\n" },
			})

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
		})

		it("ignores an original for a different message", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			expandRow()

			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			respond({ type: "originalContent", originalContentInfo: { ts: TS + 1, content: "old line\n" } })

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
		})
	})
})
