import deepEqual from "fast-deep-equal";
/** Holds the result of the newest tool build. An older build cannot replace it. */
export class McpToolStatusTracker {
    onChange;
    /** `null` means that the build declares all allowed MCP tools. */
    value = null;
    /** The newest build limits MCP tools. It can attach every scoped tool, so value can be null. */
    gated = false;
    newestBuild = 0;
    constructor(onChange) {
        this.onChange = onChange;
    }
    /** Call at the start of a build. Call the returned function with its result. */
    begin() {
        const build = ++this.newestBuild;
        return (status, gated) => {
            if (build !== this.newestBuild)
                return;
            this.gated = gated;
            if (deepEqual(status, this.value))
                return;
            this.value = status;
            this.onChange();
        };
    }
}
//# sourceMappingURL=mcpToolStatus.js.map