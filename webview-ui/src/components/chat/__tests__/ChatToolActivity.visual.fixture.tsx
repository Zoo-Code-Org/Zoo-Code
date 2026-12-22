import { ChatRowContent } from "../ChatRow"
import { ChatTextAreaStory } from "./ChatTextArea.visual.fixture"

export function ChatToolActivityStory() {
	return (
		<ChatTextAreaStory canCancelTask>
			<div className="space-y-2">
				{[
					{ path: "src/index.ts", ts: 1, active: false },
					{ path: "src/app.ts", ts: 2, active: true },
				].map(({ path, ts, active }) => (
					<div key={ts} data-testid={active ? "active-tool" : "inactive-tool"}>
						<ChatRowContent
							message={{
								type: "ask",
								ask: "tool",
								text: JSON.stringify({ tool: "readFile", path }),
								ts,
								isAnswered: true,
							}}
							isToolActive={active}
							isLast={active}
							isStreaming={false}
							isExpanded={false}
							onToggleExpand={() => undefined}
						/>
					</div>
				))}
			</div>
		</ChatTextAreaStory>
	)
}
