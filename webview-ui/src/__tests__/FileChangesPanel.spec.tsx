import React from "react"
import { act } from "@testing-library/react"
import { createTwoFilesPatch } from "diff"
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
			act(() => {
				window.dispatchEvent(new MessageEvent("message", { data: message }))
			})
		}

		const requestsOfType = (type: string) =>
			mockPostMessage.mock.calls.map(([m]) => m).filter((m: { type: string }) => m.type === type)

		function respondWithFile(content: string, requestId = requestsOfType("readFileContent").at(-1)?.requestId) {
			respond({ type: "fileContent", requestId, fileContent: { path: "src/foo.ts", content } })
		}

		it("requests nothing until a row is expanded, then asks for the final and the original content", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			fireEvent.click(screen.getByText("1 file(s) changed in this conversation").closest("button")!)

			expect(mockPostMessage).not.toHaveBeenCalled()

			fireEvent.click(screen.getByTestId("accordian-toggle"))

			expect(requestsOfType("readFileContent")).toEqual([
				{ type: "readFileContent", text: "src/foo.ts", requestId: expect.any(String), taskId: undefined },
			])
			expect(requestsOfType("readOriginalContent")).toEqual([
				{ type: "readOriginalContent", messageTs: TS, messageId: undefined, taskId: undefined },
			])
		})

		it("shows the recorded edit while an approved write may still be pending", () => {
			const request: ClineMessage = { type: "say", say: "api_req_started", ts: TS, messageId: "request" }
			const edit = createEditWithOriginal({ originalContent: "before save\n", diff: "+recorded edit" })
			const { rerender } = renderPanel([request, edit], "task")
			expandRow()

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+recorded edit")
			expect(requestsOfType("readFileContent")).toHaveLength(0)
			expect(requestsOfType("readOriginalContent")).toHaveLength(0)

			// The next request starts after the tool returns. Its timestamp can match
			// the edit, so the transcript order determines the boundary.
			rerender(
				<TranslationProvider>
					<FileChangesPanel
						clineMessages={[request, edit, { ...request, messageId: "next-request" }]}
						taskId="task"
					/>
				</TranslationProvider>,
			)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+recorded edit")
			expect(requestsOfType("readFileContent")).toHaveLength(0)
			const row = screen.getByTestId("accordian-toggle")
			fireEvent.click(row)
			fireEvent.click(row)
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			respondWithFile("after save\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+after save")
		})

		it("can read older files even when another file has an edit in the current request", () => {
			const originalContent = "old line\n"
			const first = createEditWithOriginal({ originalContent, diff: "+earlier edit" })
			const older = createEditWithOriginal({ path: "src/older.ts", originalContent })
			const request: ClineMessage = { type: "say", say: "api_req_started", ts: TS }
			const current = createEditWithOriginal({ diff: "+current edit" })
			renderPanel([first, older, request, current], "task")
			fireEvent.click(screen.getByRole("button", { name: /2 file/ }))
			for (const row of screen.getAllByTestId("accordian-toggle")) fireEvent.click(row)

			expect(screen.getAllByTestId("accordian-code")[0]).toHaveTextContent("+earlier edit +current edit")
			expect(requestsOfType("readFileContent")).toEqual([
				{ type: "readFileContent", text: "src/older.ts", taskId: "task", requestId: expect.any(String) },
			])
		})

		it("discards a destination snapshot when the current request can overwrite it with a move", () => {
			const earlier = createEditWithOriginal({ originalContent: "original\n", diff: "+recorded destination" })
			const request: ClineMessage = { type: "say", say: "api_req_started", ts: TS }
			const move = createEditWithOriginal({
				path: "src/source.ts",
				movePath: "./src/FOO.ts",
				diff: "+replacement",
			})
			const { rerender } = renderPanel([earlier, request], "task")
			expandRow()
			const { requestId } = requestsOfType("readFileContent")[0]
			respondWithFile("before move\n", requestId)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+before move")
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[earlier, request, move]} taskId="task" />
				</TranslationProvider>,
			)

			const destination = screen.getAllByTestId("accordian-toggle")[0]
			expect(screen.getAllByTestId("accordian-code")[0]).toHaveTextContent("+recorded destination")
			fireEvent.click(destination)
			fireEvent.click(destination)
			respondWithFile("late pre-move reply\n", requestId)
			expect(screen.getAllByTestId("accordian-code")[0]).toHaveTextContent("+recorded destination")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
		})

		it("can reopen a row after a disk read fails", () => {
			renderPanel([createEditWithOriginal({ originalContent: "original\n", diff: "+recorded edit" })], "task")
			expandRow()
			const first = requestsOfType("readFileContent")[0]
			respond({
				type: "fileContent",
				requestId: first.requestId,
				fileContent: { path: "src/foo.ts", content: null, error: "Cannot read file" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+recorded edit")
			const row = screen.getByTestId("accordian-toggle")
			fireEvent.click(row)
			fireEvent.click(row)
			const requests = requestsOfType("readFileContent")
			expect(requests).toHaveLength(2)
			expect(requests[1].requestId).not.toBe(first.requestId)
			respondWithFile("read on reopen\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+read on reopen")
		})

		it("keeps an empty inline original (new file) without requesting it", () => {
			renderPanel([createEditWithOriginal({ tool: "newFileCreated", originalContent: "" })])
			expandRow()

			respondWithFile("new line\n")

			expect(requestsOfType("readOriginalContent")).toEqual([])
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new line")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("the recorded diff")
		})

		it("shows the merged diff once both the original and the final content arrive", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			expandRow()

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")

			respondWithFile("new line\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")

			respond({ type: "originalContent", originalContentInfo: { ts: TS, content: "old line\n" } })
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+new line")
		})

		it("reads only when opened and drops replies from a previous view of the same file", () => {
			const edit = createEditWithOriginal({ originalContent: "old line\n" })
			const { rerender } = renderPanel([edit], "task")
			expandRow()
			const firstId = requestsOfType("readFileContent")[0].requestId
			const stream: ClineMessage = { type: "say", say: "text", ts: TS + 1, text: "streaming" }
			const show = (messages: ClineMessage[], taskId = "task") => {
				rerender(
					<TranslationProvider>
						<FileChangesPanel clineMessages={messages} taskId={taskId} />
					</TranslationProvider>,
				)
			}

			show([edit, stream])
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			respondWithFile("", firstId)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			show([edit, { ...stream, text: "streaming more" }])
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
			show([edit, { type: "say", say: "api_req_started", ts: TS + 2 }])
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(requestsOfType("readFileContent")).toHaveLength(1)

			const changed = createFileEditMessage("src/foo.ts", "+actual edit")
			show([edit, changed])
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+actual edit")
			expect(requestsOfType("readFileContent")).toHaveLength(1)

			show([edit], "another-task")
			show([edit], "task")
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respondWithFile("stale reply\n", firstId)
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("stale reply")
			respondWithFile("fresh reply\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+fresh reply")
		})

		it("retries an unanswered read on reopen and computes a visible patch once", () => {
			const edit = createEditWithOriginal({ originalContent: "old line\n" })
			const { rerender } = renderPanel([edit], "task")
			expandRow()
			const firstId = requestsOfType("readFileContent")[0].requestId
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respondWithFile("stale\n", firstId)
			expect(createTwoFilesPatch).not.toHaveBeenCalled()
			respondWithFile("fresh\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+fresh")
			expect(createTwoFilesPatch).toHaveBeenCalledTimes(1)
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[{ ...edit }]} taskId="task" />
				</TranslationProvider>,
			)
			expect(createTwoFilesPatch).toHaveBeenCalledTimes(1)
			fireEvent.click(screen.getByRole("button", { name: /1 file/ }))
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[{ ...edit, ts: TS }]} taskId="task" />
				</TranslationProvider>,
			)
			expect(createTwoFilesPatch).toHaveBeenCalledTimes(1)
		})

		it("falls back after an edit changes in place and can read a fresh snapshot", () => {
			const first = createEditWithOriginal({ originalContent: "old line\n", diff: "+first edit" })
			const second = createEditWithOriginal({ diff: "+second edit" })
			const { rerender } = renderPanel([first, second], "task")
			expandRow()
			respondWithFile("initial snapshot\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+initial snapshot")

			const changed = { ...second, text: second.text!.replace("second edit", "corrected edit") }
			rerender(
				<TranslationProvider>
					<FileChangesPanel clineMessages={[first, changed]} taskId="task" />
				</TranslationProvider>,
			)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+first edit +corrected edit")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			fireEvent.click(screen.getByTestId("accordian-toggle"))
			respondWithFile("fresh snapshot\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+fresh snapshot")
		})

		it("does not restore a discarded disk snapshot after a chat-only rewind", () => {
			const first = createEditWithOriginal({ originalContent: "old line\n" })
			const { rerender } = renderPanel([first], "task")
			expandRow()
			respondWithFile("old snapshot\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+old snapshot")

			const next: ClineMessage = { type: "say", say: "api_req_started", ts: TS + 1 }
			const show = (messages: ClineMessage[]) =>
				rerender(
					<TranslationProvider>
						<FileChangesPanel clineMessages={messages} taskId="task" />
					</TranslationProvider>,
				)
			show([first, next, createFileEditMessage("src/foo.ts", "+later edit")])
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+later edit")
			show([first])
			expect(screen.getByTestId("accordian-toggle")).toHaveTextContent("expanded")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("+old snapshot")
			expect(requestsOfType("readFileContent")).toHaveLength(1)
		})

		it("preserves existing snapshots when the eight preview slots are occupied", () => {
			const edits = Array.from({ length: 9 }, (_, index) =>
				createEditWithOriginal({ path: "src/file-" + index, originalContent: "old\n", diff: "+recorded" }),
			)
			renderPanel(edits, "task")
			fireEvent.click(screen.getByRole("button", { name: /9 file/ }))
			const rows = screen.getAllByTestId("accordian-toggle")
			for (const row of rows.slice(0, 8)) {
				fireEvent.click(row)
				const request = requestsOfType("readFileContent").at(-1)
				respond({
					type: "fileContent",
					requestId: request.requestId,
					fileContent: { path: request.text, content: "disk\n" },
				})
			}
			fireEvent.click(rows[8])
			const diffs = screen.getAllByTestId("accordian-code")
			expect(diffs[0]).toHaveTextContent("+disk")
			expect(diffs[7]).toHaveTextContent("+disk")
			expect(diffs[8]).toHaveTextContent("+recorded")
			expect(requestsOfType("readFileContent")).toHaveLength(8)
		})

		it("refreshes the expanded rows on panel reopen and accepts the exact snapshot length limit", () => {
			renderPanel([createEditWithOriginal({ originalContent: "old\n", diff: "+recorded" })], "task")
			expandRow()
			const firstId = requestsOfType("readFileContent")[0].requestId
			respondWithFile("disk\n" + "x".repeat(256 * 1024 - 5), firstId)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+disk")
			const header = screen.getByRole("button", { name: /1 file/ })
			const reopen = () => {
				fireEvent.click(header)
				fireEvent.click(header)
			}

			reopen()
			expect(requestsOfType("readFileContent")).toHaveLength(2)
			respondWithFile("stale reply\n", firstId)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+recorded")
			respondWithFile("updated disk content\n")
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+updated disk content")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("+disk")
			expect(screen.getByTestId("accordian-code")).not.toHaveTextContent("+recorded")

			reopen()
			expect(requestsOfType("readFileContent")).toHaveLength(3)
			respondWithFile("x".repeat(256 * 1024 + 1))
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("+recorded")
		})

		it("keeps the recorded diff when the original cannot be loaded", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			expandRow()

			respondWithFile("new line\n")
			respond({ type: "originalContent", originalContentInfo: { ts: TS, content: null } })

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
			expect(requestsOfType("readOriginalContent")).toHaveLength(1)
		})

		it("does not request the original when it is already inline", () => {
			renderPanel([createEditWithOriginal({ originalContent: "old line\n" })])
			expandRow()

			expect(requestsOfType("readOriginalContent")).toHaveLength(0)

			respondWithFile("new line\n")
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

			respond({
				type: "fileContent",
				requestId: requestsOfType("readFileContent").find((request) => request.text === "src/a.ts")?.requestId,
				fileContent: { path: "src/a.ts", content: "new a\n" },
			})
			respond({
				type: "fileContent",
				requestId: requestsOfType("readFileContent").find((request) => request.text === "src/b.ts")?.requestId,
				fileContent: { path: "src/b.ts", content: "new b\n" },
			})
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

			respondWithFile("new line\n")
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-A", content: "old line\n" },
			})
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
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
			respondWithFile("new line\n")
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

			expect(requestsOfType("readOriginalContent")).toHaveLength(1)
			expect(screen.getByTestId("accordian-code")).toHaveTextContent("-old line")
		})

		it("ignores an original answered for a different task", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })], "task-1")
			expandRow()

			respondWithFile("new line\n")
			respond({
				type: "originalContent",
				originalContentInfo: { ts: TS, taskId: "task-2", content: "old line\n" },
			})

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
		})

		it("ignores an original for a different message", () => {
			renderPanel([createEditWithOriginal({ originalContentLength: 5000 })])
			expandRow()

			respondWithFile("new line\n")
			respond({ type: "originalContent", originalContentInfo: { ts: TS + 1, content: "old line\n" } })

			expect(screen.getByTestId("accordian-code")).toHaveTextContent("the recorded diff")
		})
	})
})
