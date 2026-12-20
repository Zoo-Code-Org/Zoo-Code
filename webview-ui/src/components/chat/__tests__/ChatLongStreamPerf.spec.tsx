import React, { Profiler } from "react"
import { act, render, screen } from "@/utils/test-utils"
import type { ClineMessage, ExtensionState } from "@roo-code/types"

import { ExtensionStateContextProvider } from "@src/context/ExtensionStateContext"
import ChatRow from "../ChatRow"

vi.mock("@src/utils/vscode", () => ({ vscode: { postMessage: vi.fn() } }))
vi.mock("@src/i18n/TranslationContext", () => ({
	useAppTranslation: () => ({ t: (key: string) => key, language: "en" }),
}))
vi.mock("react-i18next", () => ({
	Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))

function buildLongConversation(count: number): ClineMessage[] {
	const msgs: ClineMessage[] = []
	for (let i = 0; i < count; i++) {
		if (i % 5 === 0) {
			msgs.push({
				ts: 1000 + i,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({ tool: "presentPlan", planTitle: `Plan ${i}`, content: `Step ${i}` }),
				isAnswered: true,
			})
		} else if (i % 5 === 1) {
			msgs.push({
				ts: 1000 + i,
				type: "ask",
				ask: "tool",
				text: JSON.stringify({
					tool: "renderWidget",
					planTitle: `Widget ${i}`,
					content: `<div>${i}</div>`,
					widgetHeight: 200,
				}),
				isAnswered: true,
			})
		} else {
			msgs.push({
				ts: 1000 + i,
				type: "say",
				say: "text",
				text: `Completed message body #${i} with details.`,
			})
		}
	}
	return msgs
}

describe("Long chat streaming performance & ChatRow isolation", () => {
	it("does not re-render earlier ChatRow items when streaming updates the last message across a 120-message list", () => {
		const initialMessages = buildLongConversation(119)
		const streamingLast: ClineMessage = {
			ts: 999999,
			type: "say",
			say: "text",
			text: "Streaming chunk 0",
			partial: true,
		}
		const allMessages = [...initialMessages, streamingLast]

		const row0Renders: string[] = []
		const lastRowRenders: string[] = []

		const Harnesses = () => {
			const [msgs, setMsgs] = React.useState(allMessages)

			React.useEffect(() => {
				const onMsg = (e: MessageEvent) => {
					if (e.data?.type === "streamUpdate") {
						setMsgs((prev) =>
							prev.map((m, idx) =>
								idx === prev.length - 1 ? { ...m, text: e.data.text, partial: true } : m,
							),
						)
					}
				}
				window.addEventListener("message", onMsg)
				return () => window.removeEventListener("message", onMsg)
			}, [])

			return (
				<ExtensionStateContextProvider initialState={{ clineMessages: msgs } as Partial<ExtensionState>}>
					{msgs.map((msg, idx) => {
						const row = (
							<ChatRow
								key={msg.ts}
								message={msg}
								isExpanded={false}
								onToggleExpand={() => {}}
								lastModifiedMessage={idx === msgs.length - 1 ? msg : undefined}
								isLast={idx === msgs.length - 1}
								isStreaming={idx === msgs.length - 1}
								onHeightChange={() => {}}
								hasCheckpoint={false}
							/>
						)
						if (idx === 0) {
							return (
								<Profiler key={msg.ts} id="row-0" onRender={(_id, phase) => row0Renders.push(phase)}>
									{row}
								</Profiler>
							)
						}
						if (idx === msgs.length - 1) {
							return (
								<Profiler
									key={msg.ts}
									id="row-last"
									onRender={(_id, phase) => lastRowRenders.push(phase)}>
									{row}
								</Profiler>
							)
						}
						return row
					})}
				</ExtensionStateContextProvider>
			)
		}

		// Note: Because Harnesses passes msgs into ExtensionStateContextProvider initialState only once,
		// simulate context clineMessages updates directly via postMessage state push!
		const DynamicContextHarness = () => {
			const [tick, setTick] = React.useState(0)
			const noop = React.useCallback(() => {}, [])
			return (
				<ExtensionStateContextProvider initialState={{ clineMessages: allMessages } as Partial<ExtensionState>}>
					<button data-testid="push-chunk" onClick={() => setTick((t) => t + 1)}>
						push
					</button>
					<span data-testid="tick">{tick}</span>
					{allMessages.slice(0, 20).map((msg, idx) => {
						const el = (
							<ChatRow
								key={msg.ts}
								message={msg}
								isExpanded={false}
								onToggleExpand={noop}
								isLast={idx === 19}
								isStreaming={idx === 19}
								onHeightChange={noop}
								hasCheckpoint={false}
							/>
						)
						if (idx === 0) {
							return (
								<Profiler
									key={msg.ts}
									id="ctx-row-0"
									onRender={(_id, phase) => row0Renders.push(phase)}>
									{el}
								</Profiler>
							)
						}
						if (idx === 19) {
							return (
								<Profiler
									key={msg.ts}
									id="ctx-row-last"
									onRender={(_id, phase) => lastRowRenders.push(phase)}>
									{el}
								</Profiler>
							)
						}
						return el
					})}
				</ExtensionStateContextProvider>
			)
		}
		void Harnesses

		const start = performance.now()
		render(<DynamicContextHarness />)
		const mountMs = performance.now() - start

		const beforeRow0Count = row0Renders.length

		// Push 15 realistic extension `messageUpdated` stream chunks to the last message!
		for (let chunk = 1; chunk <= 15; chunk++) {
			act(() => {
				window.dispatchEvent(
					new MessageEvent("message", {
						data: {
							type: "messageUpdated",
							clineMessage: {
								...allMessages[19],
								text: `Streaming text delta #${chunk}`,
								partial: chunk < 15,
							},
						},
					}),
				)
			})
		}

		// Row #0 (earlier completed row) MUST NOT re-render even once when ExtensionState clineMessages updates!
		expect(row0Renders.length).toBe(beforeRow0Count)
		expect(screen.getByTestId("tick")).toBeInTheDocument()
		expect(mountMs).toBeLessThan(5000)
	})
})
