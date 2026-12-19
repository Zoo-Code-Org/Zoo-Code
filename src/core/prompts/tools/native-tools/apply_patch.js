const apply_patch_DESCRIPTION = `Create, update, move, or delete files with a compact patch. Wrap sections in "*** Begin Patch" and "*** End Patch". Use headers "*** Add File: <path>", "*** Delete File: <path>", or "*** Update File: <path>" (optionally followed by "*** Move to: <new path>"). In update hunks, prefix context lines with a space, removals with "-", additions with "+"; start hunks with @@ and include nearby context when needed.`;
const apply_patch = {
    type: "function",
    function: {
        name: "apply_patch",
        description: apply_patch_DESCRIPTION,
        parameters: {
            type: "object",
            properties: {
                patch: {
                    type: "string",
                    description: "The complete patch text in the apply_patch format, starting with '*** Begin Patch' and ending with '*** End Patch'.",
                },
            },
            required: ["patch"],
            additionalProperties: false,
        },
    },
};
export default apply_patch;
//# sourceMappingURL=apply_patch.js.map