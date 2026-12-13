import type OpenAI from "openai"

const BROWSER_ACTION_DESCRIPTION = `Interact with a real Chromium/Chrome browser controlled by Playwright. Use this tool to open web pages (including localhost dev servers), verify rendered UI visually via screenshots, click elements, fill/type into inputs, hover, scroll, press keys, wait for async UI updates, and inspect console/runtime errors.

Security & Privacy:
- Never type or fill passwords, API keys, tokens, or other secrets unless explicitly provided and confirmed by the user.

Parameters:
- action: (required) One of:
  - "launch": Launch the browser and navigate to \`url\` (closes any previous session if open). Must be called before other browser actions.
  - "click": Click at \`coordinate\` ("x,y", e.g. "450,300") on the current viewport.
  - "hover": Move the mouse cursor to \`coordinate\` ("x,y").
  - "type": Type \`text\` using the keyboard into the currently focused element (appends without clearing).
  - "fill": Replace text in the target input (clicks \`coordinate\` first if given, selects all, clears, and types \`text\`).
  - "press_key": Press a keyboard key named in \`text\` (e.g. "Enter", "Tab", "Escape", "ArrowDown", "Control+a").
  - "wait": Wait for \`text\` milliseconds (100-10000, default 1000) and capture a fresh screenshot.
  - "scroll_down": Scroll down by ~75% of the viewport height.
  - "scroll_up": Scroll up by ~75% of the viewport height.
  - "close": Close the active browser session when finished.
- url: (nullable) Full http:// or https:// URL to open (required when action is "launch", otherwise null).
- coordinate: (nullable) "x,y" viewport coordinates (required when action is "click" or "hover", optional for "fill", otherwise null).
- text: (nullable) Text to type/fill, key name for "press_key", or milliseconds string for "wait" (otherwise null).`

export default {
	type: "function",
	function: {
		name: "browser_action",
		description: BROWSER_ACTION_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [
						"launch",
						"click",
						"hover",
						"type",
						"fill",
						"press_key",
						"wait",
						"scroll_down",
						"scroll_up",
						"close",
					],
					description: "Browser action to perform",
				},
				url: {
					type: ["string", "null"],
					description: "Target http:// or https:// URL when action is 'launch', otherwise null",
				},
				coordinate: {
					type: ["string", "null"],
					description:
						"Viewport coordinate as 'x,y' when action is 'click', 'hover', or optionally 'fill', otherwise null",
				},
				text: {
					type: ["string", "null"],
					description:
						"Text to type/fill (never secrets without confirmation), key name for 'press_key', or ms duration for 'wait', otherwise null",
				},
			},
			required: ["action", "url", "coordinate", "text"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
