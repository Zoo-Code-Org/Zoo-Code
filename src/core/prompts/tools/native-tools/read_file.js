// ─── Constants ────────────────────────────────────────────────────────────────
/** Default maximum lines to return per file (Codex-inspired predictable limit) */
export const DEFAULT_LINE_LIMIT = 2000;
/** Maximum characters per line before truncation */
export const MAX_LINE_LENGTH = 2000;
/** Default indentation levels to include above anchor (0 = unlimited) */
export const DEFAULT_MAX_LEVELS = 0;
// ─── Helper Functions ─────────────────────────────────────────────────────────
/**
 * Generates the file support note, optionally including image format support.
 *
 * @param supportsImages - Whether the model supports image processing
 * @returns Support note string
 */
function getReadFileSupportsNote(supportsImages) {
    if (supportsImages) {
        return `Supports text extraction from PDF and DOCX files. Automatically processes and returns image files (PNG, JPG, JPEG, GIF, BMP, SVG, WEBP, ICO, AVIF) for visual analysis. May not handle other binary files properly.`;
    }
    return `Supports text extraction from PDF and DOCX files, but may not handle other binary files properly.`;
}
// ─── Schema Builder ───────────────────────────────────────────────────────────
/**
 * Creates the read_file tool definition with Codex-inspired modes.
 *
 * Two reading modes are supported:
 *
 * 1. **Slice Mode** (default): Simple offset/limit reading
 *    - Reads contiguous lines starting from `offset` (1-based, default: 1)
 *    - Limited to `limit` lines (default: 2000)
 *    - Predictable and efficient for agent planning
 *
 * 2. **Indentation Mode**: Semantic code block extraction
 *    - Anchored on a specific line number (1-based)
 *    - Extracts the block containing that line plus context
 *    - Respects code structure based on indentation hierarchy
 *    - Useful for extracting functions, classes, or logical blocks
 *
 * @param options - Configuration options for the tool
 * @returns Native tool definition for read_file
 */
export function createReadFileTool(options = {}) {
    const { supportsImages = false } = options;
    const description = "Read a file with numbered lines (reads exactly one file per call; batch with multiple parallel read_file calls). Never copy `137 | ` prefixes into edits. " +
        "Modes: 'slice' (default offset/limit) for exploration, or 'indentation' (requires indentation.anchor_line) to extract complete semantic blocks. " +
        `Defaults: ${DEFAULT_LINE_LIMIT} lines max, ${MAX_LINE_LENGTH} chars/line. ` +
        getReadFileSupportsNote(supportsImages);
    const indentationProperties = {
        anchor_line: {
            type: "integer",
            description: "Required 1-based line inside the target function/class/block.",
        },
        max_levels: {
            type: "integer",
            description: "Max enclosing indentation levels (0 = unlimited).",
        },
        include_siblings: {
            type: "boolean",
            description: "Include sibling blocks at the same indentation level (default: false).",
        },
        include_header: {
            type: "boolean",
            description: "Include top-of-file imports/header comments (default: true).",
        },
        max_lines: {
            type: "integer",
            description: "Hard cap on returned lines.",
        },
    };
    const properties = {
        path: {
            type: "string",
            description: "Workspace-relative file path",
        },
        mode: {
            type: "string",
            enum: ["slice", "indentation"],
            description: "'slice' (default offset/limit) or 'indentation' (extract block around anchor_line).",
        },
        offset: {
            type: "integer",
            description: "1-based starting line (slice mode, default: 1)",
        },
        limit: {
            type: "integer",
            description: `Max lines to return (slice mode, default: ${DEFAULT_LINE_LIMIT})`,
        },
        indentation: {
            type: "object",
            description: "Options for mode='indentation' (requires anchor_line).",
            properties: indentationProperties,
            required: [],
            additionalProperties: false,
        },
    };
    return {
        type: "function",
        function: {
            name: "read_file",
            description,
            strict: true,
            parameters: {
                type: "object",
                properties,
                required: ["path"],
                additionalProperties: false,
            },
        },
    };
}
//# sourceMappingURL=read_file.js.map