import { useState, type ComponentProps } from "react"
import { providerIdentifiers } from "@roo-code/types"

import { render, fireEvent, screen, act, within } from "@src/utils/test-utils"
import { useExtensionState } from "@src/context/ExtensionStateContext"
import { vscode } from "@src/utils/vscode"
import * as pathMentions from "@src/utils/path-mentions"

import { ChatTextArea } from "../ChatTextArea"

const { captureKeyDown } = vi.hoisted(() => ({ captureKeyDown: vi.fn() }))

vi.mock("react-textarea-autosize", async (importOriginal) => {
	const { default: Textarea } = await importOriginal<typeof import("react-textarea-autosize")>()
	const { createElement, forwardRef } = await import("react")
	return {
		default: forwardRef<HTMLTextAreaElement, ComponentProps<typeof Textarea>>((props, ref) => {
			captureKeyDown(props.onKeyDown)
			return createElement(Textarea, { ...props, ref })
		}),
	}
})

vi.mock("@src/utils/vscode", () => ({
	vscode: {
		postMessage: vi.fn(),
	},
}))

vi.mock("@src/components/common/CodeBlock")
vi.mock("@src/components/common/MarkdownBlock")
vi.mock("@src/utils/path-mentions", () => ({
	convertToMentionPath: vi.fn((path, cwd) => {
		// Simple mock implementation that mimics the real function's behavior
		if (cwd && path.toLowerCase().startsWith(cwd.toLowerCase())) {
			const relativePath = path.substring(cwd.length)
			return "@" + (relativePath.startsWith("/") ? relativePath : "/" + relativePath)
		}
		return path
	}),
}))

// Get the mocked postMessage function
const mockPostMessage = vscode.postMessage as ReturnType<typeof vi.fn>
const mockConvertToMentionPath = pathMentions.convertToMentionPath as ReturnType<typeof vi.fn>

// Mock ExtensionStateContext
vi.mock("@src/context/ExtensionStateContext")

describe("ChatTextArea", () => {
	const defaultProps = {
		inputValue: "",
		setInputValue: vi.fn(),
		onSend: vi.fn(),
		sendingDisabled: false,
		selectApiConfigDisabled: false,
		onSelectImages: vi.fn(),
		shouldDisableImages: false,
		placeholderText: "Type a message...",
		selectedImages: [],
		setSelectedImages: vi.fn(),
		onHeightChange: vi.fn(),
		setMode: vi.fn(),
	}

	beforeEach(() => {
		vi.clearAllMocks()
		// Default mock implementation for useExtensionState
		;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
			filePaths: [],
			openedTabs: [],
			apiConfiguration: {
				apiProvider: providerIdentifiers.anthropic,
			},
			taskHistory: [],
			cwd: "/test/workspace",
			browserToolEnabled: true,
			setBrowserToolEnabled: vi.fn(),
		})
	})

	it("keeps the textarea key handler stable while using the latest send callback", () => {
		const first = vi.fn()
		const latest = vi.fn()
		const { rerender } = render(<ChatTextArea {...defaultProps} inputValue="first" onSend={first} />)
		const keyDown = captureKeyDown.mock.lastCall?.[0]

		rerender(<ChatTextArea {...defaultProps} inputValue="updated" onSend={latest} />)

		expect(keyDown).toBeDefined()
		expect(captureKeyDown.mock.lastCall?.[0]).toBe(keyDown)
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
		expect(first).not.toHaveBeenCalled()
		expect(latest).toHaveBeenCalledTimes(1)
	})

	it("cancels editing on Escape after composition ends", () => {
		const cancel = vi.fn()
		render(<ChatTextArea {...defaultProps} isEditMode onCancel={cancel} />)
		const textarea = screen.getByRole("textbox")
		expect(fireEvent.keyDown(textarea, { key: "Escape", isComposing: true })).toBe(true)
		expect(cancel).not.toHaveBeenCalled()
		expect(fireEvent.keyDown(textarea, { key: "Escape" })).toBe(false)
		expect(cancel).toHaveBeenCalledTimes(1)
	})

	it("leaves Escape alone outside edit mode", () => {
		const cancel = vi.fn()
		render(<ChatTextArea {...defaultProps} onCancel={cancel} />)
		expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })).toBe(true)
		expect(cancel).not.toHaveBeenCalled()
	})

	it("handles Escape in edit mode without an onCancel callback", () => {
		render(<ChatTextArea {...defaultProps} isEditMode />)
		expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })).toBe(false)
	})

	it.each([false, true])("only autofocuses the mounted input when this document has focus=%s", (hasFocus) => {
		const documentFocus = vi.spyOn(document, "hasFocus").mockReturnValue(hasFocus)
		const focusedElements: HTMLElement[] = []
		const originalFocus = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "focus")
		if (!originalFocus) {
			throw new Error("Expected the test setup to define HTMLElement.focus")
		}
		// The shared setup replaces focus with an accessor, so restore its descriptor after the test.
		Object.defineProperty(HTMLElement.prototype, "focus", {
			configurable: true,
			get: () =>
				function (this: HTMLElement) {
					focusedElements.push(this)
				},
		})
		const outsideInput = document.createElement("input")
		document.body.append(outsideInput)
		outsideInput.focus()
		try {
			render(<ChatTextArea {...defaultProps} />)
			expect(focusedElements[0]).toBe(outsideInput)
			expect(focusedElements).toHaveLength(hasFocus ? 2 : 1)
			if (hasFocus) {
				expect(focusedElements[1]).toBeInstanceOf(HTMLTextAreaElement)
			}
		} finally {
			documentFocus.mockRestore()
			Object.defineProperty(HTMLElement.prototype, "focus", originalFocus)
			outsideInput.remove()
		}
	})

	it("shows Files, Folder, Mentions, Actions and Browser in the plus menu while speech is idle", () => {
		const setBrowserToolEnabled = vi.fn()
		;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
			filePaths: [],
			openedTabs: [],
			apiConfiguration: {
				apiProvider: providerIdentifiers.anthropic,
			},
			taskHistory: [],
			cwd: "/test/workspace",
			browserToolEnabled: true,
			setBrowserToolEnabled,
		})

		render(<ChatTextArea {...defaultProps} inputValue="Draft" />)
		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))
		const actions = within(screen.getByTestId("composer-actions-menu")).getAllByRole("button")

		expect(actions).toHaveLength(8)
		expect(actions[0]).toHaveAccessibleName("chat:composerMenu.files")
		expect(actions[1]).toHaveAccessibleName("chat:composerMenu.folder")
		expect(actions[2]).toHaveAccessibleName("chat:composerMenu.mentions")
		expect(actions[3]).toHaveAccessibleName("chat:composerMenu.actions")
		expect(actions[4]).toHaveTextContent("chat:enhancePrompt")
		expect(actions[5]).toHaveTextContent("chat:composerMenu.browser")
		expect(actions[6]).toHaveTextContent("chat:composerMenu.sandbox")
		expect(actions[7]).toHaveAccessibleName("chat:indexingStatus.ready")
		expect(
			within(screen.getByTestId("composer-actions-menu")).getByRole("link", {
				name: "chat:zooCodeAuth.signIn",
			}),
		).toBeInTheDocument()

		fireEvent.click(actions[5])
		expect(setBrowserToolEnabled).toHaveBeenCalledWith(false)
		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "updateSettings",
			updatedSettings: { browserToolEnabled: false },
		})
	})

	it("sends the typed text to enhancePrompt from the plus menu", () => {
		render(<ChatTextArea {...defaultProps} inputValue="Help me refactor this" />)
		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))

		fireEvent.click(
			within(screen.getByTestId("composer-actions-menu")).getByRole("button", {
				name: "chat:enhancePrompt",
			}),
		)

		expect(mockPostMessage).toHaveBeenCalledWith({
			type: "enhancePrompt",
			text: "Help me refactor this",
		})
	})

	it("clears the enhancing state when an enhancedPrompt response arrives", () => {
		render(<ChatTextArea {...defaultProps} inputValue="Help me refactor this" />)
		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))
		fireEvent.click(
			within(screen.getByTestId("composer-actions-menu")).getByRole("button", {
				name: "chat:enhancePrompt",
			}),
		)

		const trigger = screen.getByTestId("composer-overflow-trigger")
		expect(trigger.querySelector(".animate-spin")).not.toBeNull()
		expect(trigger).toHaveAttribute("aria-busy", "true")

		fireEvent.click(trigger)
		const pendingButton = within(screen.getByTestId("composer-actions-menu")).getByRole("button", {
			name: "chat:enhancePrompt",
		})
		expect(pendingButton).toBeDisabled()

		act(() => {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "enhancedPrompt" } }))
		})

		expect(pendingButton).not.toBeDisabled()
		expect(trigger.querySelector(".animate-spin")).toBeNull()
		expect(trigger).toHaveAttribute("aria-busy", "false")
	})

	it("offers dashboard and sign out in the plus menu when authenticated", () => {
		;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
			filePaths: [],
			openedTabs: [],
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
			taskHistory: [],
			cwd: "/test/workspace",
			browserToolEnabled: true,
			setBrowserToolEnabled: vi.fn(),
			zooCodeIsAuthenticated: true,
			zooCodeBaseUrl: "https://app.example.test",
			uriScheme: "vscode",
			deviceName: "test-device",
		})

		render(<ChatTextArea {...defaultProps} inputValue="Draft" />)
		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))
		const menu = within(screen.getByTestId("composer-actions-menu"))

		expect(menu.getByRole("link", { name: "chat:zooCodeAuth.goToDashboard" })).toBeInTheDocument()
		fireEvent.click(menu.getByRole("button", { name: "chat:zooCodeAuth.signOut" }))
		expect(mockPostMessage).toHaveBeenCalledWith({ type: "zooCodeSignOut" })
	})

	describe("enhanced prompt response", () => {
		it("should update input value using native browser methods when receiving enhanced prompt", () => {
			const setInputValue = vi.fn()

			// Mock document.execCommand
			const mockExecCommand = vi.fn().mockReturnValue(true)
			Object.defineProperty(document, "execCommand", {
				value: mockExecCommand,
				writable: true,
			})

			const { container } = render(
				<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Original prompt" />,
			)

			const textarea = container.querySelector("textarea")!

			// Mock textarea methods
			const mockSelect = vi.fn()
			const mockFocus = vi.fn()
			textarea.select = mockSelect
			textarea.focus = mockFocus

			// Simulate receiving enhanced prompt message
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "enhancedPrompt",
						text: "Enhanced test prompt",
					},
				}),
			)

			// Verify native browser methods were used
			expect(mockFocus).toHaveBeenCalled()
			expect(mockSelect).toHaveBeenCalled()
			expect(mockExecCommand).toHaveBeenCalledWith("insertText", false, "Enhanced test prompt")
		})

		it("should fallback to setInputValue when execCommand is not available", () => {
			const setInputValue = vi.fn()

			// Mock document.execCommand to be undefined (not available)
			Object.defineProperty(document, "execCommand", {
				value: undefined,
				writable: true,
			})

			render(<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Original prompt" />)

			// Simulate receiving enhanced prompt message
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						type: "enhancedPrompt",
						text: "Enhanced test prompt",
					},
				}),
			)

			// Verify fallback to setInputValue was used
			expect(setInputValue).toHaveBeenCalledWith("Enhanced test prompt")
		})

		it("routes the enhanced prompt through the generated-text setter when provided", () => {
			const setInputValue = vi.fn()
			const setInputValueGenerated = vi.fn()
			Object.defineProperty(document, "execCommand", { value: undefined, writable: true })

			render(
				<ChatTextArea
					{...defaultProps}
					setInputValue={setInputValue}
					setInputValueGenerated={setInputValueGenerated}
					inputValue="Original prompt"
				/>,
			)

			window.dispatchEvent(
				new MessageEvent("message", { data: { type: "enhancedPrompt", text: "Enhanced test prompt" } }),
			)

			expect(setInputValueGenerated).toHaveBeenCalledWith("Enhanced test prompt")
			expect(setInputValue).not.toHaveBeenCalled()
		})

		it("routes the native enhanced-prompt input event through the generated-text setter, then manual edits through setInputValue", () => {
			const setInputValue = vi.fn()
			const setInputValueGenerated = vi.fn()
			// Mimic the browser: execCommand fires an input event on the textarea.
			const target: { el?: HTMLTextAreaElement } = {}
			Object.defineProperty(document, "execCommand", {
				value: vi.fn((_cmd: string, _ui: boolean, value: string) => {
					if (target.el) {
						fireEvent.input(target.el, { target: { value } })
					}
					return true
				}),
				writable: true,
			})

			const { container } = render(
				<ChatTextArea
					{...defaultProps}
					setInputValue={setInputValue}
					setInputValueGenerated={setInputValueGenerated}
					inputValue="Original prompt"
				/>,
			)
			const textarea = container.querySelector("textarea")!
			target.el = textarea

			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", { data: { type: "enhancedPrompt", text: "Enhanced test prompt" } }),
				)
			})

			expect(setInputValueGenerated).toHaveBeenCalledWith("Enhanced test prompt")
			expect(setInputValue).not.toHaveBeenCalled()

			fireEvent.change(textarea, { target: { value: "typed by hand" } })

			expect(setInputValue).toHaveBeenCalledWith("typed by hand")
		})

		it("should not crash when textarea ref is not available", () => {
			const setInputValue = vi.fn()

			render(<ChatTextArea {...defaultProps} setInputValue={setInputValue} />)

			// Simulate receiving enhanced prompt message when textarea ref might not be ready
			expect(() => {
				window.dispatchEvent(
					new MessageEvent("message", {
						data: {
							type: "enhancedPrompt",
							text: "Enhanced test prompt",
						},
					}),
				)
			}).not.toThrow()
		})
	})

	describe("multi-file drag and drop", () => {
		const mockCwd = "/Users/test/project"

		beforeEach(() => {
			vi.clearAllMocks()
			;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
				filePaths: [],
				openedTabs: [],
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
				},
				cwd: mockCwd,
			})
			mockConvertToMentionPath.mockClear()
		})

		it("should process multiple file paths separated by newlines", () => {
			const setInputValue = vi.fn()

			const { container } = render(
				<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Initial text" />,
			)

			// Create a mock dataTransfer object with text data containing multiple file paths
			const dataTransfer = {
				getData: vi.fn().mockReturnValue("/Users/test/project/file1.js\n/Users/test/project/file2.js"),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// Verify convertToMentionPath was called for each file path
			expect(mockConvertToMentionPath).toHaveBeenCalledTimes(2)
			expect(mockConvertToMentionPath).toHaveBeenCalledWith("/Users/test/project/file1.js", mockCwd)
			expect(mockConvertToMentionPath).toHaveBeenCalledWith("/Users/test/project/file2.js", mockCwd)

			// Verify setInputValue was called with the correct value
			// The mock implementation of convertToMentionPath will convert the paths to @/file1.js and @/file2.js
			expect(setInputValue).toHaveBeenCalledWith("@/file1.js @/file2.js Initial text")
		})

		it("should filter out empty lines in the dragged text", () => {
			const setInputValue = vi.fn()

			const { container } = render(
				<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Initial text" />,
			)

			// Create a mock dataTransfer object with text data containing empty lines
			const dataTransfer = {
				getData: vi.fn().mockReturnValue("/Users/test/project/file1.js\n\n/Users/test/project/file2.js\n\n"),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// Verify convertToMentionPath was called only for non-empty lines
			expect(mockConvertToMentionPath).toHaveBeenCalledTimes(2)

			// Verify setInputValue was called with the correct value
			expect(setInputValue).toHaveBeenCalledWith("@/file1.js @/file2.js Initial text")
		})

		it("should correctly update cursor position after adding multiple mentions", () => {
			const setInputValue = vi.fn()
			const initialCursorPosition = 5

			const { container } = render(
				<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Hello world" />,
			)

			// Set the cursor position manually
			const textArea = container.querySelector("textarea")
			if (textArea) {
				textArea.selectionStart = initialCursorPosition
				textArea.selectionEnd = initialCursorPosition
			}

			// Create a mock dataTransfer object with text data
			const dataTransfer = {
				getData: vi.fn().mockReturnValue("/Users/test/project/file1.js\n/Users/test/project/file2.js"),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// The cursor position should be updated based on the implementation in the component
			expect(setInputValue).toHaveBeenCalledWith("@/file1.js @/file2.js Hello world")
		})

		it("should handle very long file paths correctly", () => {
			const setInputValue = vi.fn()

			const { container } = render(<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />)

			// Create a very long file path
			const longPath =
				"/Users/test/project/very/long/path/with/many/nested/directories/and/a/very/long/filename/with/extension.typescript"

			// Create a mock dataTransfer object with the long path
			const dataTransfer = {
				getData: vi.fn().mockReturnValue(longPath),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// Verify convertToMentionPath was called with the long path
			expect(mockConvertToMentionPath).toHaveBeenCalledWith(longPath, mockCwd)

			// The mock implementation will convert it to @/very/long/path/...
			expect(setInputValue).toHaveBeenCalledWith(
				"@/very/long/path/with/many/nested/directories/and/a/very/long/filename/with/extension.typescript ",
			)
		})

		it("should handle paths with special characters correctly", () => {
			const setInputValue = vi.fn()

			const { container } = render(<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />)

			// Create paths with special characters
			const specialPath1 = "/Users/test/project/file with spaces.js"
			const specialPath2 = "/Users/test/project/file-with-dashes.js"
			const specialPath3 = "/Users/test/project/file_with_underscores.js"
			const specialPath4 = "/Users/test/project/file.with.dots.js"

			// Create a mock dataTransfer object with the special paths
			const dataTransfer = {
				getData: vi.fn().mockReturnValue(`${specialPath1}\n${specialPath2}\n${specialPath3}\n${specialPath4}`),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// Verify convertToMentionPath was called for each path
			expect(mockConvertToMentionPath).toHaveBeenCalledTimes(4)
			expect(mockConvertToMentionPath).toHaveBeenCalledWith(specialPath1, mockCwd)
			expect(mockConvertToMentionPath).toHaveBeenCalledWith(specialPath2, mockCwd)
			expect(mockConvertToMentionPath).toHaveBeenCalledWith(specialPath3, mockCwd)
			expect(mockConvertToMentionPath).toHaveBeenCalledWith(specialPath4, mockCwd)

			// Verify setInputValue was called with the correct value
			expect(setInputValue).toHaveBeenCalledWith(
				"@/file with spaces.js @/file-with-dashes.js @/file_with_underscores.js @/file.with.dots.js ",
			)
		})

		it("should handle paths outside the current working directory", () => {
			const setInputValue = vi.fn()

			const { container } = render(<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />)

			// Create paths outside the current working directory
			const outsidePath = "/Users/other/project/file.js"

			// Mock the convertToMentionPath function to return the original path for paths outside cwd
			mockConvertToMentionPath.mockImplementationOnce((path, _cwd) => {
				return path // Return original path for this test
			})

			// Create a mock dataTransfer object with the outside path
			const dataTransfer = {
				getData: vi.fn().mockReturnValue(outsidePath),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// Verify convertToMentionPath was called with the outside path
			expect(mockConvertToMentionPath).toHaveBeenCalledWith(outsidePath, mockCwd)

			// Verify setInputValue was called with the original path
			expect(setInputValue).toHaveBeenCalledWith("/Users/other/project/file.js ")
		})

		it("should do nothing when dropped text is empty", () => {
			const setInputValue = vi.fn()

			const { container } = render(
				<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Initial text" />,
			)

			// Create a mock dataTransfer object with empty text
			const dataTransfer = {
				getData: vi.fn().mockReturnValue(""),
				files: [],
			}

			// Simulate drop event
			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer,
				preventDefault: vi.fn(),
			})

			// Verify convertToMentionPath was not called
			expect(mockConvertToMentionPath).not.toHaveBeenCalled()

			// Verify setInputValue was not called
			expect(setInputValue).not.toHaveBeenCalled()
		})

		describe("dragover acceptance", () => {
			// jsdom has no DragEvent constructor, so build a plain cancelable
			// Event and attach the drag payload the React handler expects.
			const fireDragOver = (element: Element, types: string[], shiftKey = false) => {
				const event = new Event("dragover", { bubbles: true, cancelable: true })
				const dataTransfer = { types, files: [], dropEffect: "none" }
				Object.defineProperty(event, "dataTransfer", { value: dataTransfer })
				Object.defineProperty(event, "shiftKey", { value: shiftKey })
				fireEvent(element, event)
				return { event, dataTransfer }
			}

			it.each([
				"Files",
				"resourceurls",
				"codeeditors",
				"codefiles",
				"application/vnd.code.uri-list",
				"RESOURCEURLS",
			])("accepts %s drags without Shift", (type) => {
				const { container } = render(<ChatTextArea {...defaultProps} />)

				const { event, dataTransfer } = fireDragOver(container.querySelector(".chat-text-area")!, [type])

				expect(event.defaultPrevented).toBe(true)
				expect(dataTransfer.dropEffect).toBe("copy")
				expect(container.querySelector(".border-dashed")).not.toBeNull()
			})

			it.each([["text/plain"], ["text/uri-list"], ["text/plain", "text/uri-list"]])(
				"keeps native behavior and clears the highlight for drag types %j without Shift",
				(...types) => {
					const { container } = render(<ChatTextArea {...defaultProps} />)
					const target = container.querySelector(".chat-text-area")!
					fireDragOver(target, ["Files"])
					expect(container.querySelector(".border-dashed")).not.toBeNull()

					const { event, dataTransfer } = fireDragOver(target, types)

					expect(event.defaultPrevented).toBe(false)
					expect(dataTransfer.dropEffect).toBe("none")
					expect(container.querySelector(".border-dashed")).toBeNull()
				},
			)

			it("still accepts plain text drags when Shift is held", () => {
				const { container } = render(<ChatTextArea {...defaultProps} />)

				const { event, dataTransfer } = fireDragOver(
					container.querySelector(".chat-text-area")!,
					["text/plain"],
					true,
				)

				expect(event.defaultPrevented).toBe(true)
				expect(dataTransfer.dropEffect).toBe("copy")
				expect(container.querySelector(".border-dashed")).not.toBeNull()
			})
		})

		describe("prompt history navigation", () => {
			const mockClineMessages = [
				{ type: "say", say: "user_feedback", text: "First prompt", ts: 1000 },
				{ type: "say", say: "user_feedback", text: "Second prompt", ts: 2000 },
				{ type: "say", say: "user_feedback", text: "Third prompt", ts: 3000 },
			]

			beforeEach(() => {
				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					clineMessages: mockClineMessages,
					cwd: "/test/workspace",
				})
			})

			it("should navigate to previous prompt on arrow up when cursor is at beginning", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!
				// Ensure cursor is at the beginning
				textarea.setSelectionRange(0, 0)

				// Simulate arrow up key press
				fireEvent.keyDown(textarea, { key: "ArrowUp" })

				// Should set the newest conversation message (first in reversed array)
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")
			})

			it("restores the draft with its segments after history navigation", () => {
				const draft = [{ text: "ctx @/a", source: "generated" as const }]
				const setInputValueWithSegments = vi.fn()
				const { container } = render(
					<ChatTextArea
						{...defaultProps}
						inputValue="ctx @/a"
						getInputSegments={() => draft}
						setInputValueWithSegments={setInputValueWithSegments}
					/>,
				)
				const textarea = container.querySelector("textarea")!
				textarea.setSelectionRange(0, 0)

				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValueWithSegments).toHaveBeenLastCalledWith("Third prompt", [
					{ text: "Third prompt", source: "generated" },
				])

				fireEvent.keyDown(textarea, { key: "ArrowDown" })
				expect(setInputValueWithSegments).toHaveBeenLastCalledWith("ctx @/a", draft)
			})

			it.each([
				{ inputType: "historyUndo", generated: true },
				{ inputType: "historyRedo", generated: true },
				{ inputType: "insertText", generated: false },
			])("marks the draft generated only for $inputType: $generated", ({ inputType, generated }) => {
				const setInputValue = vi.fn()
				const setInputValueWithSegments = vi.fn()
				const { container } = render(
					<ChatTextArea
						{...defaultProps}
						inputValue=""
						setInputValue={setInputValue}
						setInputValueWithSegments={setInputValueWithSegments}
					/>,
				)
				const textarea = container.querySelector("textarea")!

				fireEvent.input(textarea, { target: { value: "ctx @/secret" }, inputType })

				if (generated) {
					expect(setInputValueWithSegments).toHaveBeenCalledWith("ctx @/secret", [
						{ text: "ctx @/secret", source: "generated" },
					])
					expect(setInputValue).not.toHaveBeenCalled()
				} else {
					expect(setInputValue).toHaveBeenCalledWith("ctx @/secret")
					expect(setInputValueWithSegments).not.toHaveBeenCalled()
				}
			})

			it("should navigate through history with multiple arrow up presses", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// First arrow up - newest conversation message
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")

				// Update input value to simulate the state change
				setInputValue.mockClear()

				// Second arrow up - previous conversation message
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Second prompt")
			})

			it("should navigate forward with arrow down", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Go back in history first (index 0 -> "Third prompt", then index 1 -> "Second prompt")
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				setInputValue.mockClear()

				// Navigate forward (from index 1 back to index 0)
				fireEvent.keyDown(textarea, { key: "ArrowDown" })
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")
			})

			it("should preserve current input when starting navigation", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Current input" />,
				)

				const textarea = container.querySelector("textarea")!

				// Navigate to history
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")

				setInputValue.mockClear()

				// Navigate back to current input
				fireEvent.keyDown(textarea, { key: "ArrowDown" })
				expect(setInputValue).toHaveBeenCalledWith("Current input")
			})

			it("should reset history navigation when user types", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Navigate to history
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				setInputValue.mockClear()

				// Type something
				fireEvent.change(textarea, { target: { value: "New input", selectionStart: 9 } })

				// Should reset history navigation
				expect(setInputValue).toHaveBeenCalledWith("New input")
			})

			it("should reset history navigation when sending message", () => {
				const onSend = vi.fn()
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea
						{...defaultProps}
						onSend={onSend}
						setInputValue={setInputValue}
						inputValue="Test message"
					/>,
				)

				const textarea = container.querySelector("textarea")!

				// Navigate to history first
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				setInputValue.mockClear()

				// Send message
				fireEvent.keyDown(textarea, { key: "Enter" })

				expect(onSend).toHaveBeenCalled()
			})

			it("should navigate history when cursor is at first line", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Clear any calls from initial render
				setInputValue.mockClear()

				// With empty input, cursor is at first line by default
				// Arrow up should navigate history
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")
			})

			it("should filter history by current workspace", () => {
				const mixedClineMessages = [
					{ type: "say", say: "user_feedback", text: "Workspace 1 prompt", ts: 1000 },
					{ type: "say", say: "user_feedback", text: "Other workspace prompt", ts: 2000 },
					{ type: "say", say: "user_feedback", text: "Workspace 1 prompt 2", ts: 3000 },
				]

				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					clineMessages: mixedClineMessages,
					cwd: "/test/workspace",
				})

				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Should show conversation messages newest first (after reverse)
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Workspace 1 prompt 2")

				setInputValue.mockClear()
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Other workspace prompt")
			})

			it("should handle empty conversation history gracefully", () => {
				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					clineMessages: [],
					cwd: "/test/workspace",
				})

				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Should not crash or call setInputValue
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).not.toHaveBeenCalled()
			})

			it("should ignore empty or whitespace-only messages", () => {
				const clineMessagesWithEmpty = [
					{ type: "say", say: "user_feedback", text: "Valid prompt", ts: 1000 },
					{ type: "say", say: "user_feedback", text: "", ts: 2000 },
					{ type: "say", say: "user_feedback", text: "   ", ts: 3000 },
					{ type: "say", say: "user_feedback", text: "Another valid prompt", ts: 4000 },
				]

				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					clineMessages: clineMessagesWithEmpty,
					cwd: "/test/workspace",
				})

				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Should skip empty messages, newest first for conversation
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Another valid prompt")

				setInputValue.mockClear()
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Valid prompt")
			})

			it("should use task history (oldest first) when no conversation messages exist", () => {
				const mockTaskHistory = [
					{ task: "First task", workspace: "/test/workspace" },
					{ task: "Second task", workspace: "/test/workspace" },
					{ task: "Third task", workspace: "/test/workspace" },
				]

				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: mockTaskHistory,
					clineMessages: [], // No conversation messages
					cwd: "/test/workspace",
				})

				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				const textarea = container.querySelector("textarea")!

				// Should show task history oldest first (chronological order)
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("First task")

				setInputValue.mockClear()
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Second task")
			})

			it("should reset navigation position when switching between history sources", () => {
				const setInputValue = vi.fn()
				const { rerender } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />,
				)

				// Start with task history
				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [
						{ task: "Task 1", workspace: "/test/workspace" },
						{ task: "Task 2", workspace: "/test/workspace" },
					],
					clineMessages: [],
					cwd: "/test/workspace",
				})

				rerender(<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />)

				const textarea = document.querySelector("textarea")!

				// Navigate in task history
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Task 1")

				// Switch to conversation messages
				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					clineMessages: [
						{ type: "say", say: "user_feedback", text: "Message 1", ts: 1000 },
						{ type: "say", say: "user_feedback", text: "Message 2", ts: 2000 },
					],
					cwd: "/test/workspace",
				})

				setInputValue.mockClear()
				rerender(<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="" />)

				// Should start from beginning of conversation history (newest first)
				fireEvent.keyDown(textarea, { key: "ArrowUp" })
				expect(setInputValue).toHaveBeenCalledWith("Message 2")
			})

			it("should not navigate history with arrow up when cursor is not at beginning", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Some text here" />,
				)

				const textarea = container.querySelector("textarea")!
				// Set cursor to middle of text (not at beginning)
				textarea.setSelectionRange(5, 5)

				// Clear any calls from initial render
				setInputValue.mockClear()

				// Simulate arrow up key press
				fireEvent.keyDown(textarea, { key: "ArrowUp" })

				// Should not navigate history, allowing default behavior (move cursor to start)
				expect(setInputValue).not.toHaveBeenCalled()
			})

			it("should navigate history with arrow up when cursor is at beginning", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Some text here" />,
				)

				const textarea = container.querySelector("textarea")!
				// Set cursor to beginning of text
				textarea.setSelectionRange(0, 0)

				// Clear any calls from initial render
				setInputValue.mockClear()

				// Simulate arrow up key press
				fireEvent.keyDown(textarea, { key: "ArrowUp" })

				// Should navigate to history since cursor is at beginning
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")
			})

			it("should navigate history with Command+Up when cursor is at beginning", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Some text here" />,
				)

				const textarea = container.querySelector("textarea")!
				// Set cursor to beginning of text
				textarea.setSelectionRange(0, 0)

				// Clear any calls from initial render
				setInputValue.mockClear()

				// Simulate Command+Up key press
				fireEvent.keyDown(textarea, { key: "ArrowUp", metaKey: true })

				// Should navigate to history since cursor is at beginning (same as regular Up)
				expect(setInputValue).toHaveBeenCalledWith("Third prompt")
			})

			it("should not navigate history with Command+Up when cursor is not at beginning", () => {
				const setInputValue = vi.fn()
				const { container } = render(
					<ChatTextArea {...defaultProps} setInputValue={setInputValue} inputValue="Some text here" />,
				)

				const textarea = container.querySelector("textarea")!
				// Set cursor to middle of text (not at beginning)
				textarea.setSelectionRange(5, 5)

				// Clear any calls from initial render
				setInputValue.mockClear()

				// Simulate Command+Up key press
				fireEvent.keyDown(textarea, { key: "ArrowUp", metaKey: true })

				// Should not navigate history, allowing default behavior (same as regular Up)
				expect(setInputValue).not.toHaveBeenCalled()
			})
		})
	})

	describe("slash command highlighting", () => {
		const mockCommands = [
			{ name: "setup", source: "project", description: "Setup the project" },
			{ name: "deploy", source: "global", description: "Deploy the application" },
			{ name: "test-command", source: "project", description: "Test command with dash" },
		]

		beforeEach(() => {
			;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
				filePaths: [],
				openedTabs: [],
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
				},
				taskHistory: [],
				cwd: "/test/workspace",
				commands: mockCommands,
			})
		})

		it("moves through slash menu entries and inserts a command without sending", () => {
			const send = vi.fn()
			function Composer() {
				const [inputValue, setInputValue] = useState("")
				return (
					<ChatTextArea
						{...defaultProps}
						inputValue={inputValue}
						setInputValue={setInputValue}
						onSend={send}
					/>
				)
			}
			render(<Composer />)
			const textarea = screen.getByRole("textbox")
			fireEvent.change(textarea, { target: { value: "/" } })
			expect(vscode.postMessage).toHaveBeenCalledWith({ type: "requestCommands" })
			expect(screen.getByText("Deploy the application")).toBeInTheDocument()
			fireEvent.keyDown(textarea, { key: "ArrowDown" })
			fireEvent.keyDown(textarea, { key: "Enter" })
			expect(textarea).toHaveValue("/deploy ")
			expect(send).not.toHaveBeenCalled()
		})

		it("cancels an edit with Escape while the slash menu is open", () => {
			const cancel = vi.fn()
			render(<ChatTextArea {...defaultProps} isEditMode onCancel={cancel} />)
			const textarea = screen.getByRole("textbox")
			fireEvent.change(textarea, { target: { value: "/" } })
			expect(screen.getByText("Deploy the application")).toBeInTheDocument()

			fireEvent.keyDown(textarea, { key: "Escape" })

			expect(cancel).toHaveBeenCalledTimes(1)
		})

		it("should highlight valid slash commands", () => {
			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/setup the project" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// The highlighting is applied via innerHTML, so we need to check the content
			// The valid command "/setup" should be highlighted
			expect(highlightLayer.innerHTML).toContain('<mark class="mention-context-textarea-highlight">/setup</mark>')
		})

		it("should not highlight invalid slash commands", () => {
			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/invalid command" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// The invalid command "/invalid" should not be highlighted
			expect(highlightLayer.innerHTML).not.toContain(
				'<mark class="mention-context-textarea-highlight">/invalid</mark>',
			)
			// But it should still contain the text without highlighting
			expect(highlightLayer.innerHTML).toContain("/invalid")
		})

		it("should highlight only the command portion, not arguments", () => {
			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/deploy to production" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// Only "/deploy" should be highlighted, not "to production"
			expect(highlightLayer.innerHTML).toContain(
				'<mark class="mention-context-textarea-highlight">/deploy</mark>',
			)
			expect(highlightLayer.innerHTML).not.toContain(
				'<mark class="mention-context-textarea-highlight">/deploy to production</mark>',
			)
		})

		it("should handle commands with dashes and underscores", () => {
			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/test-command with args" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// The command with dash should be highlighted
			expect(highlightLayer.innerHTML).toContain(
				'<mark class="mention-context-textarea-highlight">/test-command</mark>',
			)
		})

		it("should be case-sensitive when matching commands", () => {
			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/Setup the project" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// "/Setup" (capital S) should not be highlighted since the command is "setup" (lowercase)
			expect(highlightLayer.innerHTML).not.toContain(
				'<mark class="mention-context-textarea-highlight">/Setup</mark>',
			)
			expect(highlightLayer.innerHTML).toContain("/Setup")
		})

		it("should highlight multiple valid commands in the same text", () => {
			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/setup first then /deploy" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// Both valid commands should be highlighted
			expect(highlightLayer.innerHTML).toContain('<mark class="mention-context-textarea-highlight">/setup</mark>')
			expect(highlightLayer.innerHTML).toContain(
				'<mark class="mention-context-textarea-highlight">/deploy</mark>',
			)
		})

		it("should handle mixed valid and invalid commands", () => {
			const { getByTestId } = render(
				<ChatTextArea {...defaultProps} inputValue="/setup first then /invalid then /deploy" />,
			)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// Valid commands should be highlighted
			expect(highlightLayer.innerHTML).toContain('<mark class="mention-context-textarea-highlight">/setup</mark>')
			expect(highlightLayer.innerHTML).toContain(
				'<mark class="mention-context-textarea-highlight">/deploy</mark>',
			)

			// Invalid command should not be highlighted
			expect(highlightLayer.innerHTML).not.toContain(
				'<mark class="mention-context-textarea-highlight">/invalid</mark>',
			)
			expect(highlightLayer.innerHTML).toContain("/invalid")
		})

		it("should work when no commands are available", () => {
			;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
				filePaths: [],
				openedTabs: [],
				apiConfiguration: {
					apiProvider: providerIdentifiers.anthropic,
				},
				taskHistory: [],
				cwd: "/test/workspace",
				commands: undefined,
			})

			const { getByTestId } = render(<ChatTextArea {...defaultProps} inputValue="/setup the project" />)

			const highlightLayer = getByTestId("highlight-layer")
			expect(highlightLayer).toBeInTheDocument()

			// No commands should be highlighted when commands array is undefined
			expect(highlightLayer.innerHTML).not.toContain(
				'<mark class="mention-context-textarea-highlight">/setup</mark>',
			)
			expect(highlightLayer.innerHTML).toContain("/setup")
		})
	})

	describe("selectApiConfig", () => {
		// Helper function to get the API config dropdown
		const getApiConfigDropdown = () => screen.getByTestId("dropdown-trigger")

		it("switches the catalog, provider icon, and allowed reasoning levels after the host activates a profile", () => {
			const state = vi.mocked(useExtensionState)
			const common = {
				...state(),
				listApiConfigMeta: [
					{ id: "gemini", name: "Google" },
					{ id: "deepseek", name: "DeepSeek" },
				],
			}
			state.mockReturnValue({
				...common,
				currentApiConfigName: "Google",
				apiConfiguration: { apiProvider: providerIdentifiers.gemini, apiModelId: "gemini-3.8-flash" },
			})
			const { rerender } = render(<ChatTextArea {...defaultProps} />)
			const model = () => screen.getByTestId("model-selector-trigger")
			const effort = () => screen.getByTestId("reasoning-effort-selector-trigger")
			expect(model().querySelector('[data-provider="gemini"] svg')).toBeInTheDocument()
			fireEvent.click(effort())
			expect(screen.getByTestId("reasoning-effort-option-medium")).toBeInTheDocument()

			fireEvent.click(getApiConfigDropdown())
			fireEvent.click(screen.getByRole("button", { name: "DeepSeek" }))
			expect(mockPostMessage).toHaveBeenCalledWith({ type: "loadApiConfigurationById", text: "deepseek" })
			state.mockReturnValue({
				...common,
				currentApiConfigName: "DeepSeek",
				apiConfiguration: {
					apiProvider: providerIdentifiers.deepseek,
					apiModelId: "deepseek-flash",
					reasoningEffort: "high",
				},
			})
			rerender(<ChatTextArea {...defaultProps} />)
			expect(getApiConfigDropdown()).toHaveTextContent("DeepSeek")
			expect(model().querySelector('[data-provider="deepseek"] svg')).toBeInTheDocument()
			fireEvent.click(model())
			expect(
				screen
					.getAllByTestId("model-selector-name")
					.every((item) => /^deepseek[- ]/i.test(item.textContent ?? "")),
			).toBe(true)
			fireEvent.click(model())
			fireEvent.click(effort())
			expect(screen.queryByTestId("reasoning-effort-option-medium")).not.toBeInTheDocument()
			expect(screen.getByTestId("reasoning-effort-option-high")).toHaveAttribute("aria-selected", "true")
			expect(screen.getByTestId("reasoning-effort-option-max")).toBeInTheDocument()
		})
		it("should be enabled independently of sendingDisabled", () => {
			render(<ChatTextArea {...defaultProps} sendingDisabled={true} selectApiConfigDisabled={false} />)
			const apiConfigDropdown = getApiConfigDropdown()
			expect(apiConfigDropdown).not.toHaveAttribute("disabled")
		})
		it("should be disabled when selectApiConfigDisabled is true", () => {
			render(<ChatTextArea {...defaultProps} sendingDisabled={true} selectApiConfigDisabled={true} />)
			const apiConfigDropdown = getApiConfigDropdown()
			expect(apiConfigDropdown).toHaveAttribute("disabled")
		})

		describe("enter key behavior", () => {
			it("should send on Enter and allow newline on Shift+Enter in default mode", () => {
				const onSend = vi.fn()

				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					cwd: "/test/workspace",
				})

				const { container } = render(<ChatTextArea {...defaultProps} onSend={onSend} />)

				const textarea = container.querySelector("textarea")!

				fireEvent.keyDown(textarea, { key: "Enter" })
				expect(onSend).toHaveBeenCalledTimes(1)

				const shiftEnterEvent = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true })
				fireEvent(textarea, shiftEnterEvent)
				expect(onSend).toHaveBeenCalledTimes(1)
				expect(shiftEnterEvent.defaultPrevented).toBe(false)
			})

			it("should send only on Ctrl/Cmd+Enter and allow Shift+Enter in newline mode", () => {
				const onSend = vi.fn()

				;(useExtensionState as ReturnType<typeof vi.fn>).mockReturnValue({
					filePaths: [],
					openedTabs: [],
					apiConfiguration: {
						apiProvider: providerIdentifiers.anthropic,
					},
					taskHistory: [],
					cwd: "/test/workspace",
					enterBehavior: "newline",
				})

				const { container } = render(<ChatTextArea {...defaultProps} onSend={onSend} />)

				const textarea = container.querySelector("textarea")!

				const plainEnterEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
				fireEvent(textarea, plainEnterEvent)
				expect(onSend).not.toHaveBeenCalled()
				expect(plainEnterEvent.defaultPrevented).toBe(false)

				const ctrlEnterEvent = new KeyboardEvent("keydown", {
					key: "Enter",
					ctrlKey: true,
					bubbles: true,
					cancelable: true,
				})
				fireEvent(textarea, ctrlEnterEvent)
				expect(onSend).toHaveBeenCalledTimes(1)
				expect(ctrlEnterEvent.defaultPrevented).toBe(true)

				const shiftEnterEvent = new KeyboardEvent("keydown", {
					key: "Enter",
					shiftKey: true,
					bubbles: true,
					cancelable: true,
				})
				fireEvent(textarea, shiftEnterEvent)
				expect(onSend).toHaveBeenCalledTimes(1)
				expect(shiftEnterEvent.defaultPrevented).toBe(false)
			})
		})
	})

	describe("send button visibility", () => {
		it.each([
			{ inputValue: "", selectedImages: ["data:image/png;base64,test1"] },
			{ inputValue: "Some text", selectedImages: [] },
			{ inputValue: "Some text", selectedImages: ["data:image/png;base64,test1"] },
		])("allows sending text, images, or both: %o", (draft) => {
			render(<ChatTextArea {...defaultProps} {...draft} />)
			const sendButton = screen.getByTestId("composer-send")
			expect(sendButton).toBeEnabled()
			fireEvent.click(sendButton)
			expect(defaultProps.onSend).toHaveBeenCalledTimes(1)
		})

		it("keeps the send button visible but disabled for an empty draft", () => {
			render(<ChatTextArea {...defaultProps} />)
			const sendButton = screen.getByTestId("composer-send")
			expect(sendButton).toBeVisible()
			expect(sendButton).toBeDisabled()
		})

		it("keeps stop available during streaming with an empty draft", () => {
			const onStop = vi.fn()
			render(<ChatTextArea {...defaultProps} isStreaming onStop={onStop} />)
			fireEvent.click(screen.getByTestId("composer-send"))
			expect(onStop).toHaveBeenCalledTimes(1)
			expect(defaultProps.onSend).not.toHaveBeenCalled()
		})

		it("keeps send and cancel available when editing a message", () => {
			const onCancel = vi.fn()
			render(<ChatTextArea {...defaultProps} inputValue="Edited message" isEditMode onCancel={onCancel} />)
			fireEvent.click(screen.getByTestId("composer-send"))
			expect(defaultProps.onSend).toHaveBeenCalledTimes(1)
			fireEvent.click(screen.getByRole("button", { name: "chat:cancel.title" }))
			expect(onCancel).toHaveBeenCalledTimes(1)
		})
	})

	it.each([false, true])(
		"triggers OS file selection from Files in the plus menu (shouldDisableImages=%s)",
		(disabled) => {
			const onSelectFiles = vi.fn()
			render(<ChatTextArea {...defaultProps} onSelectFiles={onSelectFiles} shouldDisableImages={disabled} />)
			const trigger = screen.getByTestId("composer-overflow-trigger")
			fireEvent.click(trigger)
			const addFiles = screen.getByRole("button", { name: "chat:composerMenu.files" })
			expect(addFiles).toBeEnabled()
			fireEvent.click(addFiles)
			expect(onSelectFiles).toHaveBeenCalledTimes(1)
			expect(trigger).toHaveAttribute("aria-expanded", "false")
		},
	)

	it("opens the folder picker from plus and inserts a folder mention without losing draft text", () => {
		const extensionState = vi.mocked(useExtensionState)
		extensionState.mockReturnValue({ ...extensionState(), filePaths: ["src/source.ts", "src/folder/"] })
		function Draft() {
			const [value, setValue] = useState("Review this next")
			return <ChatTextArea {...defaultProps} inputValue={value} setInputValue={setValue} shouldDisableImages />
		}
		render(<Draft />)
		const editor = screen.getByRole("textbox") as HTMLTextAreaElement
		editor.setSelectionRange(12, 12)
		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))
		fireEvent.click(screen.getByRole("button", { name: "chat:composerMenu.folder" }))
		expect(editor).toHaveValue("Review this @ next")
		expect(screen.queryByText("source.ts")).not.toBeInTheDocument()
		fireEvent.click(screen.getByText("folder"))
		expect(editor.value).toMatch(/^Review this @\/src\/folder\/ +next$/)
		expect(defaultProps.onSend).not.toHaveBeenCalled()
	})

	it("opens mentions and actions menus from plus and inserts selected file paths from selectedFiles", () => {
		const extensionState = vi.mocked(useExtensionState)
		extensionState.mockReturnValue({
			...extensionState(),
			cwd: "/workspace/project",
			filePaths: ["src/source.ts", "src/folder/"],
		})
		function Draft() {
			const [value, setValue] = useState("")
			return <ChatTextArea {...defaultProps} inputValue={value} setInputValue={setValue} />
		}
		render(<Draft />)
		const editor = screen.getByRole("textbox") as HTMLTextAreaElement

		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))
		fireEvent.click(screen.getByRole("button", { name: "chat:composerMenu.mentions" }))
		expect(editor).toHaveValue("@")
		expect(screen.getByText("chat:contextMenu.problems")).toBeInTheDocument()

		fireEvent.click(screen.getByTestId("composer-overflow-trigger"))
		fireEvent.click(screen.getByRole("button", { name: "chat:composerMenu.actions" }))
		expect(editor.value.startsWith("/")).toBe(true)

		fireEvent(
			window,
			new MessageEvent("message", {
				data: { type: "selectedFiles", filePaths: ["/workspace/project/src/source.ts"] },
			}),
		)
		expect(editor.value).toContain("@/src/source.ts")
	})

	describe("blank suggestion copy crash (issue #1226)", () => {
		const getSendButton = (container: HTMLElement) => {
			const buttons = container.querySelectorAll("button")
			return Array.from(buttons).find((button) => button.querySelector(".lucide-arrow-right") !== null)
		}

		it("renders without crashing and treats an undefined inputValue as empty", () => {
			// Intentionally pass the malformed value that #1226 produced at runtime:
			// clicking "Copy to input" on an empty follow-up suggestion pushed
			// `undefined` into the input state.
			const undefinedInput = { ...defaultProps, inputValue: undefined } as unknown as typeof defaultProps
			const { container } = render(<ChatTextArea {...undefinedInput} />)

			// Before the #1226 fix, mounting with an undefined inputValue threw
			// "Cannot read properties of undefined (reading 'trim')" in the
			// hasInputContent memo. It should render normally instead.

			// The normalized value drives the textarea: a malformed input renders as empty.
			const textarea = container.querySelector("textarea")
			expect(textarea).toBeInTheDocument()
			expect(textarea).toHaveValue("")

			// An undefined input behaves like an empty input: no content to send.
			const sendButton = getSendButton(container)
			expect(sendButton).toBeInTheDocument()
			expect(sendButton).toBeDisabled()
		})

		it.each([0, false, { answer: "nope" }])("treats a non-string inputValue of %p as empty", (value) => {
			// Only nullish values were normalized before the #1226 follow-up fix;
			// any other non-string value must be treated as empty, not crash.
			const badInput = { ...defaultProps, inputValue: value } as unknown as typeof defaultProps
			const { container } = render(<ChatTextArea {...badInput} />)

			// The normalized value drives the textarea: a non-string input renders as empty.
			const textarea = container.querySelector("textarea")
			expect(textarea).toBeInTheDocument()
			expect(textarea).toHaveValue("")

			const sendButton = getSendButton(container)
			expect(sendButton).toBeInTheDocument()
			expect(sendButton).toBeDisabled()
		})
	})

	describe("string operations on the normalized input (issue #1226)", () => {
		const getTextarea = (container: HTMLElement) => {
			const textarea = container.querySelector("textarea")
			if (!textarea) {
				throw new Error("expected the chat textarea to be rendered")
			}
			return textarea
		}

		it("inserts command text at the cursor via the insertTextIntoTextarea message", () => {
			render(<ChatTextArea {...defaultProps} inputValue="hello " />)

			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", { data: { type: "insertTextIntoTextarea", text: "/command" } }),
				)
			})

			// The cursor starts at 0, so the command is prepended with a trailing space.
			expect(defaultProps.setInputValue).toHaveBeenCalledWith("/command hello ")
		})

		it("inspects the characters around the cursor on Backspace without crashing", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="some text" />)
			const textarea = getTextarea(container)

			fireEvent.keyDown(textarea, { key: "Backspace" })

			// Plain text: no mention manipulation, so the input is untouched.
			expect(defaultProps.setInputValue).not.toHaveBeenCalled()
		})

		it("removes a mention on the second Backspace after deleting the space after it", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="hello @problems " />)
			const textarea = getTextarea(container)

			// Position the cursor after the trailing space and tell the component about it.
			textarea.setSelectionRange(16, 16)
			fireEvent.mouseUp(textarea)

			// First Backspace: drops the space after the mention and arms the pending flag.
			fireEvent.keyDown(textarea, { key: "Backspace" })

			// Second Backspace: removes the mention itself.
			fireEvent.keyDown(textarea, { key: "Backspace" })

			expect(defaultProps.setInputValue).toHaveBeenCalledWith("hello ")
		})

		it("resets the pending mention flag without changing the input when the cursor is not after a mention", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="hello @problems " />)
			const textarea = getTextarea(container)

			// Arm the pending flag with the first Backspace right after the mention.
			textarea.setSelectionRange(16, 16)
			fireEvent.mouseUp(textarea)
			fireEvent.keyDown(textarea, { key: "Backspace" })

			// Move the cursor away from the mention before the next Backspace.
			textarea.setSelectionRange(2, 2)
			fireEvent.mouseUp(textarea)
			fireEvent.keyDown(textarea, { key: "Backspace" })

			// removeMention finds no mention at the cursor, so the input is untouched.
			expect(defaultProps.setInputValue).not.toHaveBeenCalled()
		})

		it("adds a trailing space after a pasted URL", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="visit " />)
			const textarea = getTextarea(container)

			const pasteEvent = new window.Event("paste", { bubbles: true, cancelable: true })
			Object.defineProperty(pasteEvent, "clipboardData", {
				value: { items: [], getData: () => "https://example.com" },
			})

			act(() => {
				textarea.dispatchEvent(pasteEvent)
			})

			// The URL is inserted at cursor position 0, followed by a space.
			expect(defaultProps.setInputValue).toHaveBeenCalledWith("https://example.com visit ")
		})

		it("uses the re-rendered input when inserting command text", () => {
			const { container, rerender } = render(<ChatTextArea {...defaultProps} inputValue="hello " />)
			rerender(<ChatTextArea {...defaultProps} inputValue="updated " />)
			// Reset the DOM cursor: JSDOM moves the selection to the end of a
			// re-rendered value, so anchor the insertion at position 0 explicitly.
			getTextarea(container).setSelectionRange(0, 0)

			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", { data: { type: "insertTextIntoTextarea", text: "/command" } }),
				)
			})

			// A stale effect would still insert into the original "hello " value.
			expect(defaultProps.setInputValue).toHaveBeenCalledWith("/command updated ")
		})

		it("disables sending for whitespace but enables it after entering text", () => {
			const { rerender } = render(<ChatTextArea {...defaultProps} inputValue="   " />)
			expect(screen.getByTestId("composer-send")).toBeDisabled()
			rerender(<ChatTextArea {...defaultProps} inputValue="Text" />)
			expect(screen.getByTestId("composer-send")).toBeEnabled()
		})

		it("moves the cursor to the end of the mention on Backspace at the end of the input", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="hello @problems " />)
			const textarea = getTextarea(container)

			textarea.setSelectionRange(16, 16)
			fireEvent.mouseUp(textarea)
			fireEvent.keyDown(textarea, { key: "Backspace" })

			// Nothing follows the trailing space, so the space is not deleted; the
			// cursor moves to the end of the mention instead.
			expect(textarea.selectionStart).toBe(15)
			expect(defaultProps.setInputValue).not.toHaveBeenCalled()
		})

		it("does not intercept Backspace when a word follows the mention", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="@problems done " />)
			const textarea = getTextarea(container)

			textarea.setSelectionRange(15, 15)
			fireEvent.mouseUp(textarea)
			fireEvent.keyDown(textarea, { key: "Backspace" })

			// The mention is not at the end of the inspected prefix, so the
			// selection is untouched.
			expect(textarea.selectionStart).toBe(15)
			expect(defaultProps.setInputValue).not.toHaveBeenCalled()
		})

		it("applies the pending cursor once the pasted value commits", () => {
			const { container, rerender } = render(<ChatTextArea {...defaultProps} inputValue="visit " />)
			const textarea = getTextarea(container)

			const pasteEvent = new window.Event("paste", { bubbles: true, cancelable: true })
			Object.defineProperty(pasteEvent, "clipboardData", {
				value: { items: [], getData: () => "https://example.com" },
			})

			act(() => {
				textarea.dispatchEvent(pasteEvent)
				// Commit the value the paste handler produced so the pending cursor
				// (0 + 19 + 1 = 20) is applied against the full 26-char value.
				rerender(<ChatTextArea {...defaultProps} inputValue="https://example.com visit " />)
			})

			// A stale effect would never re-apply the intended cursor position.
			expect(defaultProps.setInputValue).toHaveBeenLastCalledWith("https://example.com visit ")
			expect(textarea.selectionStart).toBe(20)
		})

		it("inserts a pasted URL at the cursor and tracks re-rendered input", () => {
			const { container, rerender } = render(<ChatTextArea {...defaultProps} inputValue="visit this" />)
			const textarea = getTextarea(container)

			textarea.setSelectionRange(6, 6)
			fireEvent.mouseUp(textarea)

			const pasteEvent = new window.Event("paste", { bubbles: true, cancelable: true })
			Object.defineProperty(pasteEvent, "clipboardData", {
				value: { items: [], getData: () => "https://example.com" },
			})

			act(() => {
				textarea.dispatchEvent(pasteEvent)
			})

			// The URL splits "visit this" at the cursor instead of reusing the whole
			// value for the tail.
			expect(defaultProps.setInputValue).toHaveBeenLastCalledWith("visit https://example.com this")

			rerender(<ChatTextArea {...defaultProps} inputValue="changed " />)
			textarea.setSelectionRange(0, 0)
			fireEvent.mouseUp(textarea)
			act(() => {
				textarea.dispatchEvent(pasteEvent)
			})
			// A stale paste handler would repeat the original "visit this" value.
			expect(defaultProps.setInputValue).toHaveBeenLastCalledWith("https://example.com changed ")
		})

		it("re-highlights mentions after the input changes", () => {
			const { container, rerender } = render(<ChatTextArea {...defaultProps} inputValue="" />)
			rerender(<ChatTextArea {...defaultProps} inputValue="@problems" />)

			// A stale highlight effect would keep the empty highlight from the
			// initial render.
			expect(container.querySelector('[data-testid="highlight-layer"]')?.innerHTML).toContain("<mark")
		})

		it("inserts a dropped path at the cursor and preserves the tail", () => {
			const { container } = render(<ChatTextArea {...defaultProps} inputValue="abcdef" />)
			const textarea = getTextarea(container)

			textarea.setSelectionRange(3, 3)
			fireEvent.mouseUp(textarea)

			fireEvent.drop(container.querySelector(".chat-text-area")!, {
				dataTransfer: { getData: () => "/some/path", files: [] },
				preventDefault: vi.fn(),
			})

			// The remainder after the cursor ("def") is preserved.
			expect(defaultProps.setInputValue).toHaveBeenCalledWith("abc/some/path def")
		})

		it("invokes onAcceptPrimaryAction when Enter is pressed with an empty input", () => {
			const onAcceptPrimaryAction = vi.fn()
			const { container } = render(
				<ChatTextArea {...defaultProps} inputValue="" onAcceptPrimaryAction={onAcceptPrimaryAction} />,
			)
			const textarea = getTextarea(container)

			fireEvent.keyDown(textarea, { key: "Enter" })

			expect(onAcceptPrimaryAction).toHaveBeenCalledTimes(1)
			expect(defaultProps.onSend).not.toHaveBeenCalled()
		})
	})
})
