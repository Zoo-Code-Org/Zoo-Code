import type { ApiMessage } from "../task-persistence"

function isCurrentEnvironment(text: string): boolean {
	const trimmed = text.trim()
	return (
		trimmed.startsWith("<environment_details>\n<current_environment>\n") &&
		trimmed.endsWith("\n</current_environment>\n</environment_details>")
	)
}

/** Remove superseded environment state from API requests without editing saved history. */
export function projectEnvironmentHistory(messages: ApiMessage[]): ApiMessage[] {
	let latestMessage = -1
	let latestBlock = -1
	for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
		const { role, content } = messages[messageIndex]
		if (role !== "user" || !Array.isArray(content)) continue
		for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
			const block = content[blockIndex]
			if (block.type === "text" && isCurrentEnvironment(block.text)) {
				latestMessage = messageIndex
				latestBlock = blockIndex
			}
		}
	}
	if (latestMessage < 0) return messages

	return messages.flatMap((message, messageIndex) => {
		if (message.role !== "user" || !Array.isArray(message.content) || messageIndex > latestMessage) return [message]
		let changed = false
		const content = message.content.flatMap((block, blockIndex) => {
			if (
				block.type !== "text" ||
				!isCurrentEnvironment(block.text) ||
				(messageIndex === latestMessage && blockIndex === latestBlock)
			) {
				return [block]
			}
			changed = true
			return []
		})
		if (!changed) return [message]
		return content.length ? [{ ...message, content }] : []
	})
}
