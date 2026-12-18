import React, { useState } from "react"

import { providerIdentifiers } from "@roo-code/types"
import { defaultModeSlug, type Mode } from "@roo/modes"
import { AppProviders } from "../../../../playwright/AppProviders"
import { ChatRowContent } from "../ChatRow"
import { ChatTextArea } from "../ChatTextArea"

export function ChatTextAreaStory({ zooPass, working = false }: { zooPass?: boolean; working?: boolean }) {
	const [inputValue, setInputValue] = useState(working ? "" : "Audit contrast across the Zoo Code webview")
	const [selectedImages, setSelectedImages] = useState<string[]>([])
	const [mode, setMode] = useState<Mode>(defaultModeSlug)

	return (
		<AppProviders
			initialState={
				zooPass
					? {
							apiConfiguration: { apiProvider: providerIdentifiers.zooPass },
							currentApiConfigName: "Zoo Pass",
						}
					: undefined
			}>
			<div
				data-testid="chat-text-area-story"
				className="w-[488px] max-w-full rounded-lg border border-vscode-panel-border bg-vscode-editor-background p-3">
				{working && (
					<ChatRowContent
						message={{
							type: "ask",
							ask: "tool",
							text: JSON.stringify({ tool: "readFile", path: "src/index.ts" }),
							ts: 1,
							isAnswered: true,
						}}
						isToolActive
						isLast
						isStreaming={false}
						isExpanded={false}
						onToggleExpand={() => undefined}
					/>
				)}
				<ChatTextArea
					canCancelTask={working}
					inputValue={inputValue}
					setInputValue={setInputValue}
					sendingDisabled={false}
					selectApiConfigDisabled={false}
					placeholderText="Type a message"
					selectedImages={selectedImages}
					setSelectedImages={setSelectedImages}
					onSend={() => undefined}
					onSelectImages={() => undefined}
					shouldDisableImages={false}
					mode={mode}
					setMode={setMode}
					modeShortcutText="Ctrl+. for next mode"
				/>
			</div>
		</AppProviders>
	)
}
