import deepEqual from "fast-deep-equal"
import type { McpToolStatus } from "@roo-code/types"

/** Holds the result of the newest tool build. An older build cannot replace it. */
export class McpToolStatusTracker {
	/** `null` means that the build declares all allowed MCP tools. */
	value: McpToolStatus | null = null
	/** The newest build limits MCP tools. It can attach every scoped tool, so value can be null. */
	gated = false
	private newestBuild = 0

	constructor(private readonly onChange: () => void) {}

	/** Call at the start of a build. Call the returned function with its result. */
	begin(): (status: McpToolStatus | null, gated: boolean) => void {
		const build = ++this.newestBuild
		return (status, gated) => {
			if (build !== this.newestBuild) return
			this.gated = gated
			if (deepEqual(status, this.value)) return
			this.value = status
			this.onChange()
		}
	}
}
