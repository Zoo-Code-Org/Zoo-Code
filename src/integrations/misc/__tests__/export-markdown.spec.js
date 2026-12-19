import { describe, it, expect } from "vitest";
import { formatContentBlockToMarkdown } from "../export-markdown";
describe("export-markdown", () => {
    describe("formatContentBlockToMarkdown", () => {
        it("should format text blocks", () => {
            const block = { type: "text", text: "Hello, world!" };
            expect(formatContentBlockToMarkdown(block)).toBe("Hello, world!");
        });
        it("should format image blocks", () => {
            const block = {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "data" },
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Image]");
        });
        it("should format tool_use blocks with string input", () => {
            const block = { type: "tool_use", name: "read_file", id: "123", input: "file.txt" };
            expect(formatContentBlockToMarkdown(block)).toBe("[Tool Use: read_file]\nfile.txt");
        });
        it("should format tool_use blocks with object input", () => {
            const block = {
                type: "tool_use",
                name: "read_file",
                id: "123",
                input: { path: "file.txt", line_count: 10 },
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Tool Use: read_file]\nPath: file.txt\nLine_count: 10");
        });
        it("should format tool_result blocks with string content", () => {
            const block = { type: "tool_result", tool_use_id: "123", content: "File content" };
            expect(formatContentBlockToMarkdown(block)).toBe("[Tool]\nFile content");
        });
        it("should format tool_result blocks with error", () => {
            const block = {
                type: "tool_result",
                tool_use_id: "123",
                content: "Error message",
                is_error: true,
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Tool (Error)]\nError message");
        });
        it("should format tool_result blocks with array content", () => {
            const block = {
                type: "tool_result",
                tool_use_id: "123",
                content: [
                    { type: "text", text: "Line 1" },
                    { type: "text", text: "Line 2" },
                ],
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Tool]\nLine 1\nLine 2");
        });
        it("should format reasoning blocks", () => {
            const block = { type: "reasoning", text: "Let me think about this..." };
            expect(formatContentBlockToMarkdown(block)).toBe("[Reasoning]\nLet me think about this...");
        });
        it("should skip thoughtSignature blocks", () => {
            const block = { type: "thoughtSignature" };
            expect(formatContentBlockToMarkdown(block)).toBe("");
        });
        it("should handle unexpected content types", () => {
            // Deliberately malformed block exercising the default branch.
            const block = { type: "unknown_type" };
            expect(formatContentBlockToMarkdown(block)).toBe("[Unexpected content type: unknown_type]");
        });
        it("should format document blocks", () => {
            const block = {
                type: "document",
                source: { type: "base64", media_type: "application/pdf", data: "abc" },
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Document]");
        });
        it("should format search_result blocks", () => {
            const block = {
                type: "search_result",
                source: "https://example.com",
                title: "Example",
                content: [{ type: "text", text: "result text" }],
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Search Result]");
        });
        it("should format tool_reference blocks", () => {
            const block = {
                type: "tool_reference",
                tool_name: "read_file",
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Tool Reference]");
        });
        it("should format browser_state blocks", () => {
            const block = {
                type: "browser_state",
                tabs: [],
            };
            expect(formatContentBlockToMarkdown(block)).toBe("[Browser State]");
        });
    });
});
//# sourceMappingURL=export-markdown.spec.js.map