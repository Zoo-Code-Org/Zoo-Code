import React from "react"
import { createTwoFilesPatch } from "diff"
import { act } from "@testing-library/react"
import { fireEvent, render, screen } from "@/utils/test-utils"
import type { ClineMessage } from "@roo-code/types"
import { TranslationProvider } from "@/i18n/__mocks__/TranslationContext"
import FileChangesPanel from "../components/chat/FileChangesPanel"

vi.mock("diff", async (importOriginal) => {
	const actual = await importOriginal<typeof import("diff")>()
	return { ...actual, createTwoFilesPatch: vi.fn(actual.createTwoFilesPatch) }
})

const mockPostMessage = vi.fn()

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
		onToggleExpand,
	}: {
		path?: string
		code?: string
		isExpanded: boolean
		onToggleExpand: () => void
	}) => (
		<div data-testid="code-accordian">
			<span data-testid="accordian-path">{path}</span>
			<pre data-testid="accordian-code">{code}</pre>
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

		function respond(message: Record<string, unknown>) {
			if (message.type === "fileContent" && !Object.hasOwn(message, "requestId")) {
				const reply = message.fileContent as { path: string }
				const request = requestsOfType("readFileContent")
					.filter((request) => request.text === reply.path)
					.at(-1)
				message = { ...message, requestId: request?.requestId }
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
				{ type: "readFileContent", text: "src/foo.ts", requestId: expect.any(String) },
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

		it("does not send a duplicate request when switching A -> B -> A before the first response arrives", () => {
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
			const reads = requestsOfType("readFileContent")
			expect(reads).toHaveLength(1)
			respond({
				type: "fileContent",
				requestId: reads[0].requestId,
				fileContent: { path: "src/foo.ts", content: "old response\n" },
			})
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-A", content: "old line\n" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "new line\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
		})

		it("retries a lost preview at its original deadline after switching tasks and back", () => {
			vi.useFakeTimers()
			try {
				const rows = [createEditWithOriginal({ originalContent: "old line\n" })]
				const { rerender } = renderPanel(rows, "task-A")
				expandRow()
				const original = requestsOfType("readFileContent")[0].requestId
				act(() => vi.advanceTimersByTime(3000))
				for (const taskId of ["task-B", "task-A"])
					rerender(
						<TranslationProvider>
							<FileChangesPanel clineMessages={rows} taskId={taskId} />
						</TranslationProvider>,
					)
				fireEvent.click(screen.getByTestId("accordian-toggle"))
				act(() => vi.advanceTimersByTime(1999))
				expect(requestsOfType("readFileContent")).toHaveLength(1)
				act(() => vi.advanceTimersByTime(1))
				const reads = requestsOfType("readFileContent")
				expect(reads).toHaveLength(2)
				expect(reads[1].requestId).not.toBe(original)
				respond({
					type: "fileContent",
					requestId: reads[1].requestId,
					fileContent: { path: "src/foo.ts", content: "fresh line\n" },
				})
				respond({
					type: "fileContent",
					requestId: original,
					fileContent: { path: "src/foo.ts", content: "stale line\n" },
				})
				expect(screen.getByTestId("accordian-code")).toHaveTextContent("fresh line")
				expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("stale line")
				act(() => vi.advanceTimersByTime(10000))
				expect(requestsOfType("readFileContent")).toHaveLength(2)
			} finally {
				vi.useRealTimers()
			}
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

		it("keeps the row open without a new disk read when the transcript updates", () => {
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
			expect(screen.getByTestId("accordian-toggle")).toHaveTextContent("expanded")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			expect(requestsOfType("readOriginalContent")).toHaveLength(1)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new line")
		})

		it.each(["task-A", "task-B"])("starts a new read in %s even if an old request has no reply", (nextTask) => {
			const first = createEditWithOriginal({ originalContent: "original row\n" })
			const { rerender } = renderPanel([first], "task-A")
			expandRow()
			const old = requestsOfType("readFileContent")[0].requestId
			const changed = createEditWithOriginal({
				originalContent: "original row\n",
				diff: "changed recorded patch",
			})
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[changed]} taskId={nextTask} />
				</TranslationProvider>,
			)
			if (nextTask !== "task-A") fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			const current = requestsOfType("readFileContent")[1].requestId
			expect(current).not.toBe(old)
			respond({
				type: "fileContent",
				requestId: old,
				fileContent: { path: "src/foo.ts", content: "stale row\n" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("changed recorded patch")
			respond({
				type: "fileContent",
				requestId: current,
				fileContent: { path: "src/foo.ts", content: "fresh row\n" },
			})
			respond({
				type: "fileContent",
				requestId: old,
				fileContent: { path: "src/foo.ts", content: "stale row\n" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+fresh row")
			expect(requestsOfType("readFileContent")).toHaveLength(2)
		})
		it("groups dot-prefixed edits under the same path and shares one preview read", () => {
			const first = createEditWithOriginal({ path: "./src/foo.ts", originalContent: "base\n" })
			const second = { ...createEditWithOriginal({ path: "src/foo.ts", diff: "next" }), ts: TS + 1 }
			renderPanel([first, second], "task-A")
			expandRow()
			expect(requestsOfType("readFileContent")).toEqual([expect.objectContaining({ text: "src/foo.ts" })])
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "changed\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-base")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+changed")
		})
		it.each([true, false])("bounds a lost preview reply while expanded=%s", (open) => {
			vi.useFakeTimers()
			try {
				const edit = createEditWithOriginal({ originalContent: "start\n" })
				const { rerender } = renderPanel([edit], "task-A")
				expandRow()
				const stale = requestsOfType("readFileContent")[0].requestId
				rerender(
					<TranslationProvider>
						<FileChangesPanel
							taskId="task-A"
							clineMessages={[edit, { ts: TS + 1, type: "say", say: "api_req_started" }]}
						/>
					</TranslationProvider>,
				)
				if (!open) fireEvent.click(screen.getByTestId("accordian-toggle"))
				vi.advanceTimersByTime(4999)
				expect(requestsOfType("readFileContent")).toHaveLength(1)
				vi.advanceTimersByTime(1)
				expect(requestsOfType("readFileContent")).toHaveLength(open ? 2 : 1)
				if (open) {
					respond({
						type: "fileContent",
						requestId: stale,
						fileContent: { path: "src/foo.ts", content: "old row\n" },
					})
					expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("+old row")
					respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "fresh row\n" } })
					expect(screen.getByTestId("accordian-code")).toHaveTextContent("+fresh row")
				}
				vi.advanceTimersByTime(10000)
				expect(requestsOfType("readFileContent")).toHaveLength(open ? 2 : 1)
			} finally {
				vi.useRealTimers()
			}
		})

		it("refreshes an open preview once per request even without a new tool edit", () => {
			const edit = createEditWithOriginal({ originalContent: "start\n" })
			const { rerender } = renderPanel([edit], "task-A")
			expandRow()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "before\n" } })
			const renderRequest = (text: string, offset = 1) =>
				rerender(
					<TranslationProvider>
						<FileChangesPanel
							taskId="task-A"
							clineMessages={[edit, { ts: TS + offset, type: "say", say: "api_req_started", text }]}
						/>
					</TranslationProvider>,
				)
			renderRequest("start")
			renderRequest("next", 2)
			renderRequest("another", 3)
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "outdated" } })
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("outdated")
			expect(requestsOfType("readFileContent")).toHaveLength(3)
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "after\n" } })
			renderRequest("streaming", 3)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+after")
			expect(requestsOfType("readFileContent")).toHaveLength(3)
		})
		it("ignores uncorrelated replies and replies to closed rows", () => {
			renderPanel([createEditWithOriginal({ originalContent: "base\n", diff: "recorded patch" })], "task-A")
			expandRow()
			const stale = { type: "fileContent", fileContent: { path: "src/foo.ts", content: "stale\n" } }
			act(() => {
				window.dispatchEvent(new MessageEvent("message", { data: stale }))
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("recorded patch")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			respond(stale)
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("recorded patch")
			expect(requestsOfType("readFileContent")).toHaveLength(2)
		})
		it("refreshes a later edit without rereading an unchanged neighboring file", () => {
			const first = createEditWithOriginal({ originalContent: "start\n" })
			const second = { ...createEditWithOriginal({ diff: "second" }), ts: TS + 1 }
			const other = { ...createEditWithOriginal({ path: "other.ts", originalContent: "other\n" }), ts: TS + 2 }
			const { rerender } = renderPanel([first, second, other], "task-A")
			fireEvent.click(screen.getByText("2 file(s) changed in this conversation").closest("button")!)
			for (const toggle of screen.getAllByTestId("accordian-toggle")) fireEvent.click(toggle)
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "before\n" } })
			respond({ type: "fileContent", fileContent: { path: "other.ts", content: "neighbor\n" } })
			vi.mocked(createTwoFilesPatch).mockClear()
			const changed = { ...createEditWithOriginal({ diff: "revised" }), ts: TS + 1 }
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[first, changed, other]} taskId="task-A" />
				</TranslationProvider>,
			)
			expect(requestsOfType("readFileContent").map(({ text }) => text)).toEqual([
				"src/foo.ts",
				"other.ts",
				"src/foo.ts",
			])
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "after\n" } })
			expect(createTwoFilesPatch).toHaveBeenCalledTimes(1)
			expect(createTwoFilesPatch).toHaveBeenCalledWith("src/foo.ts", "src/foo.ts", "start\n", "after\n")
			const rows = screen.getAllByTestId("accordian-code").map((row) => row.textContent)
			expect(rows).toContain(createTwoFilesPatch("src/foo.ts", "src/foo.ts", "start\n", "after\n"))
			expect(rows).toContain(createTwoFilesPatch("other.ts", "other.ts", "other\n", "neighbor\n"))
		})

		it("refreshes only a changed file and reads it again after reopening", () => {
			const originalContent = "original row\n"
			const message = createEditWithOriginal({ originalContent })
			const { rerender } = renderPanel([message], "task-A")
			expandRow()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "loaded row\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+loaded row")
			const edit = createEditWithOriginal({ originalContent, diff: "changed recorded patch" })
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[edit]} taskId="task-A" />
				</TranslationProvider>,
			)
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("changed recorded patch")
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "latest row\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+latest row")
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(3)
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "reopened row\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+reopened row")
		})
		it("shows the full deletion for a successful empty file read", () => {
			renderPanel([createEditWithOriginal({ originalContent: "deleted row\n" })], "task-A")
			expandRow()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "" } })
			expect(screen.getByTestId("accordian-code").textContent).toBe(
				createTwoFilesPatch("src/foo.ts", "src/foo.ts", "deleted row\n", ""),
			)
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
			expect(requestsOfType("readFileContent")).toHaveLength(1)
		})
		it.each([null, undefined])("falls back to the recorded diff for unavailable content %s", (content) => {
			renderPanel([createEditWithOriginal({ originalContent: "original row\n" })], "task-A")
			expandRow()
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content } })
			expect(screen.getByRole("status")).toHaveTextContent("src/foo.ts")
			expect(screen.getByRole("status")).toHaveTextContent("recordedDiff")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respond({ type: "fileContent", fileContent: { path: "src/foo.ts", content: "recovered\n" } })
			expect(screen.queryByRole("status")).not.toBeInTheDocument()
			expect(screen.getByTestId("accordian-code").textContent).toBe(
				createTwoFilesPatch("src/foo.ts", "src/foo.ts", "original row\n", "recovered\n"),
			)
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
