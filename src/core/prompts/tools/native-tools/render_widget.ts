import type OpenAI from "openai"

const RENDER_WIDGET_DESCRIPTION = `Render a rich, interactive inline HTML/CSS/SVG/inline-JS widget inside the chat (charts, architecture diagrams, interactive tables, visualizers, controls).

Constraints:
- Rendered inside a strictly sandboxed offline iframe (no network requests, no external CDN scripts/styles, no parent DOM access).
- Put all markup, styles, SVG, and inline JavaScript directly inside 'html'.
- Use CSS variables --bg, --fg, --muted, --border, --accent to match the user's VS Code theme.`

export default {
	type: "function",
	function: {
		name: "render_widget",
		description: RENDER_WIDGET_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description: "Short descriptive header for the widget card",
				},
				html: {
					type: "string",
					description: "Self-contained HTML/CSS/SVG/inline-JS snippet (max 64KB, no external URLs)",
				},
				height: {
					type: ["integer", "null"],
					description: "Widget viewport height in pixels (120-640, default 300); pass null for default",
				},
			},
			required: ["title", "html", "height"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
