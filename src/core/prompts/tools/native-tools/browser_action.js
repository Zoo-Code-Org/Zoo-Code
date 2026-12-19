const BROWSER_ACTION_DESCRIPTION = `Control a Playwright Chromium browser to inspect live web UIs, capture screenshots, click/hover/fill/type/press_key/wait/scroll, and close. Must call "launch" with \`url\` first. Never enter passwords/tokens/secrets without explicit user confirmation.`;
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
                    description: "Viewport coordinate as 'x,y' when action is 'click', 'hover', or optionally 'fill', otherwise null",
                },
                text: {
                    type: ["string", "null"],
                    description: "Text to type/fill (never secrets without confirmation), key name for 'press_key', or ms duration for 'wait', otherwise null",
                },
            },
            required: ["action", "url", "coordinate", "text"],
            additionalProperties: false,
        },
    },
};
//# sourceMappingURL=browser_action.js.map