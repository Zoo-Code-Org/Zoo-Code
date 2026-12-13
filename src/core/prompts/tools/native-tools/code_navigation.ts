import type OpenAI from "openai"

const CODE_NAVIGATION_DESCRIPTION = `Query VS Code's language server (LSP) for exact symbol intelligence:
- action="definition": jump to symbol definitions at file + 1-based line + column
- action="references": find all references to a symbol at file + 1-based line + column
- action="hover": inspect inferred TypeScript/Python/etc. type signature & docs at file + line + column
- action="incoming_calls": find all callers invoking the function/method at file + line + column
- action="outgoing_calls": find all callees invoked by the function/method at file + line + column
- action="symbols": list outline symbols in a file (with path) OR search workspace symbols (with query)`

export default {
	type: "function",
	function: {
		name: "code_navigation",
		description: CODE_NAVIGATION_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["definition", "references", "symbols", "hover", "incoming_calls", "outgoing_calls"],
					description: "Navigation query type",
				},
				path: {
					type: ["string", "null"],
					description:
						"Relative file path (required for definition, references, and document symbols; null for workspace symbol search)",
				},
				line: {
					type: ["integer", "null"],
					description: "1-based line number for definition or references; pass null for symbols",
				},
				character: {
					type: ["integer", "null"],
					description: "1-based column number for definition or references (defaults to 1 if null)",
				},
				query: {
					type: ["string", "null"],
					description:
						"Search query when action='symbols' without path (workspace symbol search); pass null otherwise",
				},
			},
			required: ["action", "path", "line", "character", "query"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
