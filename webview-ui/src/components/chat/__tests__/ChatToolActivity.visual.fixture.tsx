import { ChatRowContent } from "../ChatRow"
import { ChatTextAreaStory } from "./ChatTextArea.visual.fixture"

export function ChatToolActivityStory() {
	return (
		<ChatTextAreaStory canCancelTask>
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
		</ChatTextAreaStory>
	)
}
