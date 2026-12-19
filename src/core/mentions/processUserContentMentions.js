import { parseMentions } from "./index";
/** Wraps segments in the `<user_message>` tags. The tags are generated text. */
export function wrapUserMessage(segments) {
    return [
        { text: "<user_message>\n", source: "generated" },
        ...segments,
        { text: "\n</user_message>", source: "generated" },
    ];
}
/**
 * Converts MentionContentBlocks to TextPart blocks.
 * Each file/folder mention becomes a separate text block formatted
 * to look like a read_file tool result.
 */
function contentBlocksToTextParts(contentBlocks) {
    return contentBlocks.map((block) => ({
        type: "text",
        text: block.content,
    }));
}
/**
 * Expand mentions in the user segments only. Call it where user input enters the task.
 * Generated segments pass through unchanged.
 */
export async function expandUserMentions({ segments, cwd, fileContextTracker, rooIgnoreController, showRooIgnoredFiles = false, includeDiagnosticMessages = true, maxDiagnosticMessages = 50, skillsManager, currentMode = "code", }) {
    let commandMode;
    let text = "";
    const extra = [];
    for (const segment of segments) {
        if (segment.source !== "user") {
            text += segment.text;
            continue;
        }
        const result = await parseMentions(segment.text, cwd, fileContextTracker, rooIgnoreController, showRooIgnoredFiles, includeDiagnosticMessages, maxDiagnosticMessages, skillsManager, currentMode);
        // Capture the first mode found
        if (!commandMode && result.mode) {
            commandMode = result.mode;
        }
        text += result.text;
        // File/folder content as separate blocks (formatted like read_file results)
        extra.push(...contentBlocksToTextParts(result.contentBlocks));
        if (result.slashCommandHelp) {
            extra.push({ type: "text", text: result.slashCommandHelp });
        }
    }
    return { content: [{ type: "text", text }, ...extra], mode: commandMode };
}
//# sourceMappingURL=processUserContentMentions.js.map