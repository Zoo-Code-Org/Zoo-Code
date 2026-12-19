const MANAGE_SUBAGENT_WORKTREE_DESCRIPTION = `Merge or discard an isolated git worktree produced by a write-mode subagent.
- action="merge": commits any uncommitted edits on the subagent's temporary branch, merges cleanly into the main workspace (aborting cleanly without deleting the worktree if conflicts occur), and removes the temporary worktree and branch.
- action="discard": discards all edits in the temporary worktree and deletes the temporary worktree and branch.`;
export default {
    type: "function",
    function: {
        name: "manage_subagent_worktree",
        description: MANAGE_SUBAGENT_WORKTREE_DESCRIPTION,
        strict: true,
        parameters: {
            type: "object",
            properties: {
                subagent_id: {
                    type: "string",
                    description: "The subagent session ID returned by run_subagents",
                },
                action: {
                    type: "string",
                    enum: ["merge", "discard"],
                    description: "Whether to merge the subagent worktree into the main workspace or discard it",
                },
            },
            required: ["subagent_id", "action"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=manage_subagent_worktree.js.map