const RENDER_WIDGET_DESCRIPTION = `Render a sandboxed offline HTML/CSS/SVG/inline-JS widget inside chat (no external URLs/DOM access; use --bg, --fg, --muted, --border, --accent).`;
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
};
//# sourceMappingURL=render_widget.js.map