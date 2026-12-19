import * as vscode from "vscode";
import { openAiModelInfoSaneDefaults, providerIdentifiers, getVscodeLlmModelInfo, } from "@roo-code/types";
import { SELECTOR_SEPARATOR, stringifyVsCodeLmModelSelector } from "../../shared/vsCodeSelectorUtils";
import { normalizeToolSchema } from "../../utils/json-schema";
import { convertToVsCodeLmMessages, decodeToolNameSurrogates, extractTextCountFromMessage, sanitizeSurrogates, sanitizeSurrogatesDeep, sanitizeToolNameSurrogates, } from "../transform/vscode-lm-format";
import { CONTEXT_WINDOW_EXCEEDED_STATUS } from "../../core/context/context-management/context-error-handling";
import { BaseProvider } from "./base-provider";
import { getVsCodeLmModelInfo } from "./vscode-lm-capabilities";
import { createAbortError, hasUsableTimeout, toSdkTimeoutMs } from "./utils/abort-signal";
/**
 * Converts OpenAI-format tools to VSCode Language Model tools.
 * Normalizes the JSON Schema to draft 2020-12 compliant format required by
 * GitHub Copilot's backend, converting type: ["T", "null"] to anyOf format.
 * @param tools Array of OpenAI ChatCompletionTool definitions
 * @returns Array of VSCode LanguageModelChatTool definitions
 */
function convertToVsCodeLmTools(tools) {
    return tools
        .filter((tool) => tool.type === "function")
        .map((tool) => ({
        // Declared names must stay within Copilot's ^[\w-]+$ validation while remaining distinct.
        name: sanitizeToolNameSurrogates(tool.function.name),
        description: sanitizeSurrogates(tool.function.description || ""),
        inputSchema: tool.function.parameters
            ? sanitizeSurrogatesDeep(normalizeToolSchema(tool.function.parameters))
            : undefined,
    }));
}
/** Structural check, so it holds for any host that supplies chat messages rather than one specific class. */
function isChatMessage(value) {
    return typeof value === "object" && value !== null && "role" in value && "content" in value;
}
/** True when any block, including those nested in tool results, carries an image. */
export function containsImageBlock(content) {
    return (Array.isArray(content) &&
        content.some((block) => block.type === "image" || (block.type === "tool_result" && containsImageBlock(block.content))));
}
/**
 * Handles interaction with VS Code's Language Model API for chat-based operations.
 * This handler extends BaseProvider to provide VS Code LM specific functionality.
 *
 * @extends {BaseProvider}
 *
 * @remarks
 * The handler manages a VS Code language model chat client and provides methods to:
 * - Create and manage chat client instances
 * - Stream messages using VS Code's Language Model API
 * - Retrieve model information
 *
 * @example
 * ```typescript
 * const options = {
 *   vsCodeLmModelSelector: { vendor: "copilot", family: "gpt-4" }
 * };
 * const handler = new VsCodeLmHandler(options);
 *
 * // Stream a conversation
 * const systemPrompt = "You are a helpful assistant";
 * const messages = [{ role: "user", content: "Hello!" }];
 * for await (const chunk of handler.createMessage(systemPrompt, messages)) {
 *   console.log(chunk);
 * }
 * ```
 */
/**
 * Recovery for leaked tool calls
 * ------------------------------
 * Some VS Code LM backends — notably GitHub Copilot serving Anthropic Claude models —
 * intermittently stream a tool call as PLAIN TEXT using Anthropic's internal function-call
 * XML instead of emitting a structured `LanguageModelToolCallPart`. When this happens the
 * assistant turn contains no tool_use block, so Zoo reports "no tools used" and the task stalls
 * in a retry loop. The helpers below detect the leaked markup mid-stream and replay it as a real
 * tool call. Recovery is deliberately conservative: only `<invoke>` blocks whose name matches a
 * tool we actually offered this turn are treated as calls; everything else is passed through
 * unchanged as text.
 *
 * SCOPE: only the WRAPPED variant — an `<invoke>` inside an open `<function_calls>` wrapper — is
 * recovered. A bare, unwrapped `<invoke>` is deliberately left as text: we have no observation of
 * this backend emitting one, while quoted examples and prompt-injected file content routinely
 * contain bare markup, so passing it through is the safer default rather than a security boundary.
 * Widening to the bare case needs a reproduction first.
 */
// Latching on a bare `<invoke` would let any prose mentioning the tag stop real-time streaming for
// the rest of the response, so the marker only counts once the `name="` attribute has arrived.
const LEAKED_TOOL_CALL_START = /<\/?(?:antml:)?function_calls(?:\s|>)|<(?:antml:)?invoke\s+name="/i;
/** Bounds generic tag fragments, not prefixes that can still become valid recovery markup. */
const MAX_PARTIAL_INVOKE_CARRY = 64;
/**
 * Left-to-right scan state behind the quoting heuristics: open code fence, current line start,
 * backticks seen on the current line, and whether a `<function_calls>` wrapper is open.
 *
 * State is threaded through the match loop and advanced only over newly consumed text. Rebuilding
 * each candidate's prefix and re-walking it was quadratic in message length on ordinary output.
 */
class QuotingScanState {
    openFence = null;
    wrapperOpen = false;
    /** Text of the line now being scanned, up to the point the scan has reached. */
    sameLineBefore = "";
    /** Consumes the next contiguous span of the stream. Spans must not overlap or skip text. */
    advance(span) {
        const lines = span.split("\n");
        for (const [index, line] of lines.entries()) {
            const lineStart = this.sameLineBefore.length;
            const fenceBeforeLine = this.openFence;
            this.sameLineBefore += line;
            // A wrapper opener shown as an example must not arm wrapped-only recovery for a later
            // bare invoke, so tags are read in source order and openers are ignored in quoted code.
            // A wrapper tag admits only whitespace before its `>`, so it never straddles a span
            // boundary, which always falls on the `<` of an `<invoke>` marker.
            for (const wrapperTag of line.matchAll(/<(\/?)(?:antml:)?function_calls\s*>/gi)) {
                const textBeforeTag = this.sameLineBefore.slice(0, lineStart + wrapperTag.index);
                if (this.insideInlineSpanAt(textBeforeTag)) {
                    continue;
                }
                // A closer can only ever suppress recovery, so honour it even inside a fence.
                if (wrapperTag[1] !== "") {
                    this.wrapperOpen = false;
                }
                else if (fenceBeforeLine === null && !/^ {0,3}(?:`{3,}|~{3,})/.test(this.sameLineBefore)) {
                    this.wrapperOpen = true;
                }
            }
            if (index < lines.length - 1) {
                this.openFence = this.fenceAfterCurrentLine();
                this.sameLineBefore = "";
            }
        }
    }
    /** True when the stream so far ends inside an open Markdown code fence. */
    isInsideCodeFence() {
        return this.fenceAfterCurrentLine() !== null;
    }
    /** True when the stream so far ends inside an inline code span. */
    hasOddBacktickCountOnLine() {
        return this.insideInlineSpanAt(this.sameLineBefore);
    }
    /** CommonMark: a code span closes only on a backtick run of the SAME width that opened it. */
    insideInlineSpanAt(prefix) {
        let activeWidth = 0;
        for (const run of prefix.matchAll(/`+/g)) {
            const width = run[0].length;
            if (activeWidth === 0) {
                activeWidth = width;
            }
            else if (width === activeWidth) {
                activeWidth = 0;
            }
        }
        return activeWidth !== 0;
    }
    isInsideFunctionCallsWrapper() {
        return this.wrapperOpen;
    }
    /** Fence state including the partial line now being scanned, which may itself open a fence. */
    fenceAfterCurrentLine() {
        // The scanned line never contains a newline, so the run's suffix is simply the rest of it.
        const fenceMatch = this.sameLineBefore.match(/^ {0,3}(`{3,}|~{3,})/);
        if (!fenceMatch) {
            return this.openFence;
        }
        const marker = fenceMatch[1][0];
        const width = fenceMatch[1].length;
        const suffix = this.sameLineBefore.slice(fenceMatch[0].length);
        if (!this.openFence) {
            // CommonMark: a backtick opening fence's info string may not contain a backtick.
            return marker === "`" && suffix.includes("`") ? null : { marker, width };
        }
        // CommonMark allows an info string only on an opening fence, never a closing one.
        const closesFence = marker === this.openFence.marker && width >= this.openFence.width && suffix.trim() === "";
        return closesFence ? null : this.openFence;
    }
}
/**
 * Strips well-formed tags, including nested ones. Removing a tag can reassemble a live-looking tag
 * from the characters around it (`<<invoke>>`), so tags are matched with a single-pass stack rather
 * than by re-replacing until the text stops changing.
 */
function stripTagsCompletely(text) {
    let output = "";
    // Bodies of `<` runs still awaiting a `>`; an unterminated one is never a tag, so it is emitted verbatim.
    const pendingTags = [];
    for (let iter = 0; iter < text.length; iter += 1) {
        const character = text[iter];
        if (character === "<") {
            pendingTags.push("");
        }
        else if (character === ">" && pendingTags.length > 0) {
            pendingTags.pop();
        }
        else if (pendingTags.length > 0) {
            pendingTags[pendingTags.length - 1] += character;
        }
        else {
            output += character;
        }
    }
    for (const pending of pendingTags) {
        output += `<${pending}`;
    }
    return output;
}
/**
 * Returns the length of a trailing fragment that might be the start of a leaked tool-call marker
 * split across stream chunks. Such a tail is held back until more text arrives so the marker can
 * be detected intact.
 */
export function trailingPartialToolMarkerLength(text) {
    const tailStart = text.lastIndexOf("<");
    const tail = text.slice(tailStart).toLowerCase();
    if (tailStart !== -1 &&
        [
            "<function_calls",
            "</function_calls",
            "<antml:function_calls",
            "</antml:function_calls",
            "<invoke",
            "<antml:invoke",
        ].some((marker) => marker.startsWith(tail))) {
        return tail.length;
    }
    // Whitespace in a valid unfinished opener has no length limit in the whole-input parser.
    if (/<(?:antml:)?invoke\s+(?:n(?:a(?:m(?:e(?:=)?)?)?)?)?$/i.test(text)) {
        return text.length - tailStart;
    }
    const partialTag = text.match(/<(?:antml:)?[a-zA-Z_]*$/);
    if (partialTag) {
        return partialTag[0].length <= MAX_PARTIAL_INVOKE_CARRY ? partialTag[0].length : 0;
    }
    // Non-matching invoke fragments remain bounded so ordinary prose can resume streaming.
    const partialInvoke = text.match(/<(?:antml:)?invoke\b[^<>]*$/i);
    return partialInvoke && partialInvoke[0].length <= MAX_PARTIAL_INVOKE_CARRY ? partialInvoke[0].length : 0;
}
/**
 * Words that mark nearby markup as being talked about rather than invoked.
 */
const QUOTING_CUE_PATTERN = /\b(?:never|not|do not|don't|does not|doesn't|must not|mustn't|avoid|instead of|rather than|for example|e\.g\.|such as|like this|as follows)\b/gi;
/**
 * True when a quoting cue falls in the unterminated final sentence of `sameLineBefore`. Pairing the
 * cue with a terminator-free tail in one pattern re-scanned that tail once per cue.
 */
function hasQuotingCue(sameLineBefore) {
    const lastTerminator = Math.max(sameLineBefore.lastIndexOf("."), sameLineBefore.lastIndexOf("!"), sameLineBefore.lastIndexOf("?"));
    for (const cue of sameLineBefore.matchAll(QUOTING_CUE_PATTERN)) {
        if (cue.index + cue[0].length > lastTerminator) {
            return true;
        }
    }
    return false;
}
/**
 * True when the block ending at `endIndex` is being quoted — inside a fenced code block, inside an
 * inline code span, or embedded mid-sentence in plain prose — rather than invoked.
 *
 * `scan` must already be advanced to the start of the block.
 */
function isQuotedAsCode(text, endIndex, scan) {
    if (scan.isInsideCodeFence() || scan.hasOddBacktickCountOnLine()) {
        return true;
    }
    // Narrative words after the block on the same line mean the markup is being talked about
    // (e.g. "never emit <invoke ...> directly"), which must not be replayed as a live call.
    const lineEnd = text.indexOf("\n", endIndex);
    const restOfLine = text.slice(endIndex, lineEnd === -1 ? undefined : lineEnd);
    if (stripTagsCompletely(restOfLine).trim().length > 0) {
        return true;
    }
    // A quoted invoke that ENDS its line leaves no trailing text to judge, and a real leak is
    // commonly narrated too — keying off leading prose alone regressed genuine recoveries, so only
    // this narrow cue suppresses it.
    return hasQuotingCue(stripTagsCompletely(scan.sameLineBefore));
}
/**
 * Non-string JSON Schema types a leaked parameter may be converted into, each paired with the
 * check that a parsed value must satisfy. A null-only declaration is settled by its own branch in
 * `convertLeakedParamValue` and so has no entry here.
 */
function structuredParamCheck(declaredType) {
    const checks = {
        object: (parsed) => typeof parsed === "object" && !Array.isArray(parsed),
        array: (parsed) => Array.isArray(parsed),
        number: (parsed) => Number.isFinite(parsed),
        integer: (parsed) => Number.isInteger(parsed),
        boolean: (parsed) => typeof parsed === "boolean",
    };
    // Own-property only: a schema declaring `"toString"` would otherwise inherit a live function
    // from Object.prototype and be treated as a supported type.
    return Object.hasOwn(checks, declaredType) ? checks[declaredType] : undefined;
}
/** Resolves a `["T","null"]` type union to `T` while reporting that null is permitted. */
function resolveTypeUnion(types) {
    const nullable = types.includes("null");
    const nonNullTypes = types.filter((entry) => entry !== "null");
    // A null-only union has no non-null member; leaving the type unresolved would fall back to the
    // raw string "null", so name the null type and let convertLeakedParamValue settle it.
    if (nonNullTypes.length === 0) {
        return nullable ? { type: "null", nullable } : undefined;
    }
    // Two or more non-null members leave the intended type ambiguous; picking one would coerce the
    // value to a type the tool may not accept, so the raw string is kept instead.
    return nonNullTypes.length === 1 ? { type: nonNullTypes[0], nullable } : undefined;
}
/**
 * Declared type of `paramName`, resolving a nullable `["T","null"]` union to `T` while reporting
 * that null is permitted, so an explicit null is not mistaken for a wrong-typed value.
 *
 * MCP schemas reach this provider already rewritten by `normalizeToolSchema`, which turns such a
 * union into typed `anyOf` branches. Without reading that form a declared array or object would
 * fall through to the raw string, and the tool would receive `'["a","b"]'` instead of a list.
 */
function declaredParamType(schema, paramName) {
    const properties = schema?.["properties"];
    const property = properties?.[paramName];
    const type = property?.["type"];
    if (typeof type === "string") {
        // A bare declaration permits null only when the type IS "null", which convertLeakedParamValue
        // settles on its own before reading this flag.
        return { type, nullable: false };
    }
    if (Array.isArray(type)) {
        return resolveTypeUnion(type.filter((entry) => typeof entry === "string"));
    }
    const alternatives = property?.["anyOf"];
    if (Array.isArray(alternatives)) {
        const branchTypes = [];
        for (const alternative of alternatives) {
            const branchType = alternative?.["type"];
            // Any branch that is not a simple named type (nested composition, $ref, enum-only) makes
            // the union unsupported here; bail out rather than guess at a partial reading.
            if (typeof branchType !== "string") {
                return undefined;
            }
            branchTypes.push(branchType);
        }
        return resolveTypeUnion(branchTypes);
    }
    return undefined;
}
/**
 * Context-window safety for Copilot's backend
 * -------------------------------------------
 * Copilot's backend enforces its own context window and, for third-party `sendRequest` callers,
 * trims an over-window request in a way that is NOT tool-pair-aware: it can drop the assistant
 * message holding a `tool_use` while keeping the matching `tool_result`, after which Anthropic
 * rejects the request with "unexpected tool_use_id". To keep trimming on OUR side — where
 * pairing is preserved — we shrink oversized `tool_result` payloads before sending. Only
 * `tool_result` text is truncated (never `tool_use`, assistant text, summaries, or environment
 * details), and only when the request would otherwise exceed the budget.
 */
// Text trimming uses 3 chars/token rather than ~4 for token-dense code and logs.
// Native image input is counted separately by the host before sending; this budget is text-only.
const VSCODE_LM_BUDGET_CHARS_PER_TOKEN = 3;
/**
 * Fraction of the context window the *entire* input (system prompt + tool schemas + conversation)
 * is allowed to occupy. The remaining headroom absorbs char/token estimation variance and any
 * output/overhead the backend reserves.
 */
const VSCODE_LM_INPUT_BUDGET_FRACTION = 0.8;
/** A tool_result is never shrunk below this many characters, so a truncated result stays useful. */
const MIN_TOOL_RESULT_CHARS = 2000;
/** Approximate placeholder length; the text-only budget does not measure native image tokens. */
const IMAGE_PLACEHOLDER_CHARS = 64;
function readToolResultText(block) {
    if (!block || block.type !== "tool_result") {
        return undefined;
    }
    const content = block.content;
    if (typeof content === "string") {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .filter((part) => part?.type === "text")
            .map((part) => part.text ?? "")
            .join("");
    }
    return undefined;
}
function writeToolResultText(block, text) {
    const toolResult = block;
    const content = toolResult.content;
    if (Array.isArray(content)) {
        // Preserve any non-text parts (e.g. images) and collapse the text into one truncated part.
        const nonText = content.filter((part) => part?.type !== "text");
        toolResult.content = [{ type: "text", text }, ...nonText];
        return;
    }
    toolResult.content = text;
}
/**
 * Drops a trailing lone high surrogate, whose low half was cut away. A lone surrogate cannot be
 * encoded as UTF-8, and the backend 400s the whole request when one is present.
 */
function trimTrailingHighSurrogate(text) {
    return text.length > 0 && (text.charCodeAt(text.length - 1) & 0xfc00) === 0xd800 ? text.slice(0, -1) : text;
}
/**
 * Middle-out truncate `text` to at most `maxChars`, keeping the head and tail and replacing the
 * middle with a marker noting how many characters were removed. Head/tail are preserved because
 * logs and file dumps carry the most signal at their start (structure) and end (recent output).
 */
export function middleOutTruncate(text, maxChars) {
    if (maxChars <= 0) {
        return "";
    }
    if (text.length <= maxChars) {
        return text;
    }
    const buildMarker = (removed) => `\n\n[... ${removed.toLocaleString("en-US")} characters truncated to fit the model context window ...]\n\n`;
    // Reserve room for the marker, sized against the original length so the result never grows.
    const reservedMarkerLength = buildMarker(text.length).length;
    // A budget too small to hold the marker cannot describe its own truncation without breaking the
    // maxChars promise this function makes to callers, so drop the marker and keep a bare head.
    if (maxChars <= reservedMarkerLength) {
        return trimTrailingHighSurrogate(text.slice(0, maxChars));
    }
    const keep = maxChars - reservedMarkerLength;
    const headLength = Math.ceil(keep / 2);
    const tailLength = keep - headLength;
    const head = trimTrailingHighSurrogate(text.slice(0, headLength));
    let tail = tailLength > 0 ? text.slice(text.length - tailLength) : "";
    // Likewise, don't start the tail on a lone low surrogate (its high half is in the removed middle).
    if (tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00) {
        tail = tail.slice(1);
    }
    const removed = text.length - head.length - tail.length;
    return `${head}${buildMarker(removed)}${tail}`;
}
/**
 * Estimated character cost of a whole conversation, using the same accounting as truncation.
 *
 * @internal Exported for focused implementation tests.
 */
export function estimateMessagesChars(messages) {
    return messages.reduce((sum, message) => sum + estimateContentChars(message.content), 0);
}
function estimateContentChars(content) {
    if (typeof content === "string") {
        return content.length;
    }
    if (!Array.isArray(content)) {
        return 0;
    }
    let total = 0;
    for (const block of content) {
        const type = block?.type;
        if (type === "text") {
            total += block.text?.length ?? 0;
        }
        else if (type === "tool_result") {
            total += readToolResultText(block)?.length ?? 0;
        }
        else if (type === "tool_use") {
            total += JSON.stringify(block.input ?? {}).length;
        }
        else if (type === "image") {
            total += IMAGE_PLACEHOLDER_CHARS;
        }
    }
    return total;
}
/**
 * Shrinks oversized `tool_result` payloads (largest first, middle-out) until the conversation fits
 * `budgetChars`. Mutates the tool_result blocks of the supplied messages in place — callers pass a
 * cloned array (see `createMessage`) so stored history is never mutated. A no-op when the
 * conversation already fits. `remainingChars` is the post-truncation cost, equal to
 * `estimateMessagesChars(messages)`, so callers need not re-scan.
 */
export function truncateToolResultsToFitWindow(messages, budgetChars) {
    const initialTotal = () => messages.reduce((sum, message) => sum + estimateContentChars(message.content), 0);
    if (!Number.isFinite(budgetChars) || budgetChars <= 0) {
        return { messages, remainingChars: initialTotal() };
    }
    let total = initialTotal();
    if (total <= budgetChars) {
        return { messages, remainingChars: total };
    }
    // Collect every truncatable tool_result block, largest first. The text is derived once per
    // block here because the comparator and the truncation loop below would otherwise re-derive it.
    const blockText = new Map();
    for (const message of messages) {
        if (!Array.isArray(message.content)) {
            continue;
        }
        for (const block of message.content) {
            const text = readToolResultText(block);
            if (text !== undefined) {
                blockText.set(block, text);
            }
        }
    }
    const toolResultBlocks = [...blockText.keys()];
    toolResultBlocks.sort((a, b) => (blockText.get(b)?.length ?? 0) - (blockText.get(a)?.length ?? 0));
    for (const block of toolResultBlocks) {
        if (total <= budgetChars) {
            break;
        }
        const text = blockText.get(block);
        if (text === undefined || text.length <= MIN_TOOL_RESULT_CHARS) {
            continue;
        }
        const overage = total - budgetChars;
        const target = Math.max(MIN_TOOL_RESULT_CHARS, text.length - overage);
        const truncated = middleOutTruncate(text, target);
        total -= text.length - truncated.length;
        writeToolResultText(block, truncated);
    }
    return { messages, remainingChars: total };
}
/**
 * Converts one leaked parameter's raw text to the type its schema declares.
 *
 * Leaked markup carries no types — every value arrives as text — so a tool declaring an object or
 * array (`update_todo_list.todos`, `read_file.indentation`) would otherwise receive a flat string
 * and fail downstream. Only declared non-string types are JSON-parsed; a declared (or unknown)
 * string stays literal, because parsing every value would silently turn the text `"123"` or
 * `"null"` into a number or null. A value that does not parse, or parses to the wrong type, is
 * reported as a failure so the caller can pass the block through as text rather than dispatch a
 * malformed call.
 */
function convertLeakedParamValue(raw, declared) {
    if (declared === undefined || declared.type === "string") {
        return { value: raw };
    }
    // A null-only declaration admits the literal null and nothing else, so no parse is needed.
    if (declared.type === "null") {
        return raw === "null" ? { value: null } : undefined;
    }
    const matchesDeclaredType = structuredParamCheck(declared.type);
    if (!matchesDeclaredType) {
        return undefined;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return undefined;
    }
    // Must precede the table, whose object check would otherwise accept a null.
    if (parsed === null) {
        return declared.nullable ? { value: null } : undefined;
    }
    return matchesDeclaredType(parsed) ? { value: parsed } : undefined;
}
/**
 * Parses the parameters of a leaked `<invoke>` body against the tool's schema. Returns `undefined`
 * when any parameter cannot be converted, so the whole block is failed closed to unchanged text.
 */
function parseLeakedInvokeParams(body, schema) {
    const input = {};
    const paramPattern = /<(?:antml:)?parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/(?:antml:)?parameter\s*>/gi;
    let consumedUpTo = 0;
    for (const match of body.matchAll(paramPattern)) {
        const name = match[1];
        // A `<parameter` token in the gap before this match is an opener the pattern could not
        // parse, so recovering would dispatch a call missing an argument the model wrote.
        if (/<(?:antml:)?parameter\b/i.test(body.slice(consumedUpTo, match.index ?? 0))) {
            return undefined;
        }
        // A nested unclosed `<parameter` inside the captured value means the lazy pattern swallowed
        // markup as data and dropped the inner parameter, so fail closed rather than dispatch it.
        if (/<(?:antml:)?parameter\b/i.test(match[2])) {
            return undefined;
        }
        // A repeated name means injected markup split the block into adjacent well-formed matches,
        // which would silently rebind an argument to an attacker-chosen value.
        if (Object.hasOwn(input, name)) {
            return undefined;
        }
        const converted = convertLeakedParamValue(match[2].trim(), declaredParamType(schema, name));
        if (!converted) {
            return undefined;
        }
        input[name] = converted.value;
        consumedUpTo = (match.index ?? 0) + match[0].length;
    }
    // An unclosed parameter tag is skipped by the pattern above, so recovering would dispatch a
    // call missing an argument the model wrote; fail closed instead.
    if (/<(?:antml:)?parameter\b/i.test(body.slice(consumedUpTo))) {
        return undefined;
    }
    if (schema !== undefined) {
        const props = schema.properties;
        if (props === null || props === undefined || typeof props !== "object" || Array.isArray(props)) {
            return undefined;
        }
        for (const k of Object.keys(input)) {
            if (!Object.hasOwn(props, k)) {
                return undefined;
            }
        }
    }
    return input;
}
/**
 * Extracts complete leaked `<invoke>` tool-call blocks from `text`. Only blocks whose name
 * is present in `validTools` are returned as calls; all other text (including `<invoke>`
 * blocks for unknown names) is returned as `leftoverText` so legitimate prose is preserved.
 *
 * `validTools` may be a bare name set (no schemas, so every parameter stays a literal string) or a
 * map from tool name to its parameter schema, which enables typed conversion.
 *
 * @internal Exported for focused implementation tests.
 */
export function extractLeakedToolCalls(text, validTools, precedingText = "") {
    const scan = new QuotingScanState();
    scan.advance(precedingText);
    return extractLeakedToolCallsWithState(text, validTools, scan);
}
function extractLeakedToolCallsWithState(text, validTools, scan) {
    const schemaFor = (name) => validTools instanceof Map ? validTools.get(name) : undefined;
    const calls = [];
    // Text outside recovered blocks, in stream order.
    let leftover = "";
    let lastIndex = 0;
    let scannedUpTo = 0;
    const openPattern = /<(?:antml:)?invoke\s+name="([^"]+)"\s*>/gi;
    const closePattern = /<\/(?:antml:)?invoke\s*>/gi;
    for (let open = openPattern.exec(text); open !== null; open = openPattern.exec(text)) {
        const bodyStart = open.index + open[0].length;
        closePattern.lastIndex = bodyStart;
        const close = closePattern.exec(text);
        // With no closing tag after this open there is none after any later open either.
        if (!close) {
            break;
        }
        const blockEnd = close.index + close[0].length;
        leftover += text.slice(lastIndex, open.index);
        const name = open[1];
        scan.advance(text.slice(scannedUpTo, open.index));
        // Only text outside invoke bodies may move parser state, otherwise markup quoted in one
        // block could open a wrapper or fence that changes the verdict on a later block.
        scannedUpTo = blockEnd;
        const recoverable = validTools.has(name) && scan.isInsideFunctionCallsWrapper() && !isQuotedAsCode(text, blockEnd, scan);
        // Parsing may still fail closed when a parameter doesn't match its declared type.
        const input = recoverable
            ? parseLeakedInvokeParams(text.slice(bodyStart, close.index), schemaFor(name))
            : undefined;
        if (input) {
            calls.push({ name, input });
        }
        else {
            // Not one of our tools, quoted as code, or un-convertible — keep the block as literal text.
            leftover += text.slice(open.index, blockEnd);
        }
        lastIndex = blockEnd;
        openPattern.lastIndex = blockEnd;
    }
    leftover += text.slice(lastIndex);
    scan.advance(text.slice(scannedUpTo));
    // Once a call is recovered its `<function_calls>` wrapper is spent markup, so drop every wrapper
    // tag (cosmetic; also avoids re-teaching the model this format when the turn replays as history).
    // With nothing recovered the same tags are user-visible prose and must survive verbatim.
    if (calls.length > 0) {
        leftover = leftover.replace(/<\/?(?:antml:)?function_calls\s*>/gi, "");
    }
    return { calls, leftoverText: leftover };
}
export class VsCodeLmHandler extends BaseProvider {
    options;
    client;
    disposable;
    // Provider label for the shared abort contract (createAbortError).
    providerName = "VS Code LM";
    currentRequestCancellation;
    // completePrompt requests do not use currentRequestCancellation (which belongs to
    // createMessage); they are tracked here so handler disposal cancels them too.
    activeCompletionTokens = new Set();
    constructor(options) {
        super();
        this.options = options;
        this.client = null;
        this.disposable = null;
        this.currentRequestCancellation = null;
        try {
            // Listen for model changes and reset client
            this.disposable = vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration("lm")) {
                    try {
                        this.client = null;
                        this.ensureCleanState();
                    }
                    catch (error) {
                        console.error("Error during configuration change cleanup:", error);
                    }
                }
            });
            void this.initializeClient().catch((error) => {
                console.debug("Zoo Code <Language Model API>: Initial client setup failed; retrying on first use:", error);
            });
        }
        catch (error) {
            // Ensure cleanup if constructor fails
            this.dispose();
            throw new Error(`Zoo Code <Language Model API>: Failed to initialize handler: ${error instanceof Error ? error.message : "Unknown error"}`);
        }
    }
    /**
     * Initializes the VS Code Language Model client.
     * This method is called during the constructor to set up the client.
     * This useful when the client is not created yet and call getModel() before the client is created.
     * @returns Promise<void>
     * @throws Error when client initialization fails
     */
    async initializeClient() {
        try {
            // Check if the client is already initialized
            if (this.client) {
                console.debug("Zoo Code <Language Model API>: Client already initialized");
                return;
            }
            // Create a new client instance
            this.client = await this.createClient(this.options.vsCodeLmModelSelector || {});
            console.debug("Zoo Code <Language Model API>: Client initialized successfully");
        }
        catch (error) {
            // Handle errors during client initialization
            const errorMessage = error instanceof Error ? error.message : "Unknown error";
            console.error("Zoo Code <Language Model API>: Client initialization failed:", errorMessage);
            throw new Error(`Zoo Code <Language Model API>: Failed to initialize client: ${errorMessage}`);
        }
    }
    /**
     * Creates a language model chat client based on the provided selector.
     *
     * @param selector - Selector criteria to filter language model chat instances
     * @returns Promise resolving to the first matching language model chat instance
     * @throws Error when no matching models are found with the given selector
     *
     * @example
     * const selector = { vendor: "copilot", family: "gpt-4o" };
     * const chatClient = await createClient(selector);
     */
    async createClient(selector) {
        try {
            const models = await vscode.lm.selectChatModels(selector);
            // Use first available model or create a minimal model object
            if (models && Array.isArray(models) && models.length > 0) {
                return models[0];
            }
            return this.createFallbackClient();
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : "Unknown error";
            throw new Error(`Zoo Code <Language Model API>: Failed to select model: ${errorMessage}`);
        }
    }
    /**
     * Client used when no installed model matches the selector. Subclasses whose models are not
     * interchangeable with a stub may refuse instead.
     */
    createFallbackClient() {
        return {
            id: "default-lm",
            name: "Default Language Model",
            vendor: "vscode",
            family: "lm",
            version: "1.0",
            maxInputTokens: 8192,
            sendRequest: async () => ({
                stream: (async function* () {
                    yield new vscode.LanguageModelTextPart("Language model functionality is limited. Please check VS Code configuration.");
                })(),
                text: (async function* () {
                    yield "Language model functionality is limited. Please check VS Code configuration.";
                })(),
            }),
            countTokens: async () => 0,
        };
    }
    /** Model info for a live client. */
    deriveModelInfo(client, modelId) {
        return {
            maxTokens: -1, // Unlimited tokens by default
            contextWindow: typeof client.maxInputTokens === "number"
                ? Math.max(0, client.maxInputTokens)
                : openAiModelInfoSaneDefaults.contextWindow,
            supportsImages: getVsCodeLmModelInfo(client).supportsImages,
            supportsPromptCache: true,
            inputPrice: 0,
            outputPrice: 0,
            description: `VSCode Language Model: ${modelId}`,
        };
    }
    /** Model info reported before any client exists. */
    getFallbackModelInfo() {
        return { ...openAiModelInfoSaneDefaults, supportsImages: undefined };
    }
    /** Whether image parts are sent to the model. */
    supportsImageInput(info) {
        return info.supportsImages === true;
    }
    /** Rejects a request the selected model cannot serve before anything is sent. */
    assertRequestSupported(_messages, _info) { }
    /** Rejects a request whose measured input exceeds what the model accepts. */
    assertWithinContextWindow(inputTokens, info) {
        // Native images are absent from the character budget; use the host's measured input too.
        if (this.supportsImageInput(info) &&
            inputTokens > Math.min(this.getCondenseContextWindow(), info.contextWindow)) {
            throw Object.assign(new Error("The request exceeds the selected VS Code model's input context window. Condense the conversation or start a new task."), { status: CONTEXT_WINDOW_EXCEEDED_STATUS });
        }
    }
    /** The form in which a chat message is handed to the host's token counter. */
    prepareMessageForCounting(message) {
        return this.supportsImageInput(this.getModel().info) ? message : extractTextCountFromMessage(message);
    }
    /**
     * Creates and streams a message using the VS Code Language Model API.
     *
     * @param systemPrompt - The system prompt to initialize the conversation context
     * @param messages - An array of message parameters following the Anthropic message format
     * @param metadata - Optional metadata for the message
     *
     * @yields {ApiStream} An async generator that yields either text chunks or tool calls from the model response
     *
     * @throws {Error} When vsCodeLmModelSelector option is not provided
     * @throws {Error} When the response stream encounters an error
     *
     * @remarks
     * This method handles the initialization of the VS Code LM client if not already created,
     * converts the messages to VS Code LM format, and streams the response chunks.
     * Tool calls handling is currently a work in progress.
     */
    dispose() {
        if (this.disposable) {
            this.disposable.dispose();
        }
        if (this.currentRequestCancellation) {
            this.currentRequestCancellation.cancel();
            this.currentRequestCancellation.dispose();
        }
        // Cancel every in-flight completion request: a host request still running after the
        // handler is disposed would otherwise keep streaming with no owner to stop it.
        for (const tokenSource of this.activeCompletionTokens) {
            tokenSource.cancel();
            tokenSource.dispose();
        }
        this.activeCompletionTokens.clear();
    }
    /**
     * Implements the ApiHandler countTokens interface method
     * Provides token counting for Anthropic content blocks
     *
     * @param content The content blocks to count tokens for
     * @returns A promise resolving to the token count
     */
    async countTokens(content) {
        // Copilot undercounts tool results; their length is a floor for context-management decisions.
        const toolResultChars = content.reduce((sum, block) => sum + (readToolResultText(block)?.length ?? 0), 0);
        const lengthEstimate = Math.ceil(toolResultChars / VSCODE_LM_BUDGET_CHARS_PER_TOKEN);
        if (this.supportsImageInput(this.getModel().info) && containsImageBlock(content)) {
            const counted = await this.calculateTotalInputTokens(convertToVsCodeLmMessages([{ role: "user", content }], true));
            return Math.max(counted, lengthEstimate);
        }
        // Preserve text-only counting for models that cannot send native images.
        let textContent = "";
        for (const block of content) {
            if (block.type === "text") {
                textContent += block.text || "";
            }
            else if (block.type === "image") {
                textContent += "[IMAGE]";
            }
        }
        return Math.max(await this.internalCountTokens(textContent), lengthEstimate);
    }
    /**
     * Private implementation of token counting used internally by VsCodeLmHandler
     */
    async internalCountTokens(text) {
        // Check for required dependencies
        if (!this.client) {
            console.warn("Zoo Code <Language Model API>: No client available for token counting");
            return 0;
        }
        // Validate input
        if (!text) {
            console.debug("Zoo Code <Language Model API>: Empty text provided for token counting");
            return 0;
        }
        // Create a temporary cancellation token if we don't have one (e.g., when called outside a request)
        let cancellationToken;
        let tempCancellation = null;
        if (this.currentRequestCancellation) {
            cancellationToken = this.currentRequestCancellation.token;
        }
        else {
            tempCancellation = new vscode.CancellationTokenSource();
            cancellationToken = tempCancellation.token;
        }
        try {
            // Handle different input types
            let tokenCount;
            if (typeof text === "string") {
                tokenCount = await this.client.countTokens(text, cancellationToken);
            }
            else if (isChatMessage(text)) {
                // For chat messages, ensure we have content
                if (!text.content || (Array.isArray(text.content) && text.content.length === 0)) {
                    console.debug("Zoo Code <Language Model API>: Empty chat message content");
                    return 0;
                }
                const countMessage = this.prepareMessageForCounting(text);
                tokenCount = await this.client.countTokens(countMessage, cancellationToken);
            }
            else {
                console.warn("Zoo Code <Language Model API>: Invalid input type for token counting");
                return 0;
            }
            // Validate the result
            if (typeof tokenCount !== "number") {
                console.warn("Zoo Code <Language Model API>: Non-numeric token count received:", tokenCount);
                return 0;
            }
            if (tokenCount < 0) {
                console.warn("Zoo Code <Language Model API>: Negative token count received:", tokenCount);
                return 0;
            }
            return tokenCount;
        }
        catch (error) {
            // Handle specific error types
            if (error instanceof vscode.CancellationError) {
                console.debug("Zoo Code <Language Model API>: Token counting cancelled by user");
                return 0;
            }
            const errorMessage = error instanceof Error ? error.message : "Unknown error";
            console.warn("Zoo Code <Language Model API>: Token counting failed:", errorMessage);
            // Log additional error details if available
            if (error instanceof Error && error.stack) {
                console.debug("Token counting error stack:", error.stack);
            }
            return 0; // Fallback to prevent stream interruption
        }
        finally {
            // Clean up temporary cancellation token
            if (tempCancellation) {
                tempCancellation.dispose();
            }
        }
    }
    async calculateTotalInputTokens(vsCodeLmMessages) {
        const messageTokens = await Promise.all(vsCodeLmMessages.map((msg) => this.internalCountTokens(msg)));
        return messageTokens.reduce((sum, tokens) => sum + tokens, 0);
    }
    ensureCleanState() {
        if (this.currentRequestCancellation) {
            this.currentRequestCancellation.cancel();
            this.currentRequestCancellation.dispose();
            this.currentRequestCancellation = null;
        }
    }
    /**
     * Releases one request's cancellation source. Unlike ensureCleanState(), it leaves a newer
     * request alone: a request that fails after another has started must not cancel that one.
     */
    releaseRequestCancellation(source) {
        source.cancel();
        source.dispose();
        if (this.currentRequestCancellation === source) {
            this.currentRequestCancellation = null;
        }
    }
    async getClient() {
        if (!this.client) {
            console.debug("Zoo Code <Language Model API>: Getting client with options:", {
                vsCodeLmModelSelector: this.options.vsCodeLmModelSelector,
                hasOptions: !!this.options,
                selectorKeys: this.options.vsCodeLmModelSelector ? Object.keys(this.options.vsCodeLmModelSelector) : [],
            });
            try {
                // Use default empty selector if none provided to get all available models
                const selector = this.options?.vsCodeLmModelSelector || {};
                console.debug("Zoo Code <Language Model API>: Creating client with selector:", selector);
                this.client = await this.createClient(selector);
            }
            catch (error) {
                const message = error instanceof Error ? error.message : "Unknown error";
                console.error("Zoo Code <Language Model API>: Client creation failed:", message);
                throw new Error(`Zoo Code <Language Model API>: Failed to create client: ${message}`);
            }
        }
        return this.client;
    }
    cleanMessageContent(content) {
        return this.deepClean(content);
    }
    deepClean(value) {
        if (!value) {
            return value;
        }
        if (typeof value === "string") {
            return value;
        }
        if (Array.isArray(value)) {
            return value.map((item) => this.deepClean(item));
        }
        if (typeof value === "object") {
            const cleaned = {};
            for (const [key, v] of Object.entries(value)) {
                cleaned[key] = this.deepClean(v);
            }
            return cleaned;
        }
        return value;
    }
    async *createMessage(systemPrompt, messages, metadata) {
        // Ensure clean state before starting a new request
        this.ensureCleanState();
        // The VS Code LanguageModelChat API cannot carry an AbortSignal, so the
        // request cancellation is established before client initialization and a
        // pre-aborted external signal is reported immediately instead of being
        // sent to the host.
        const externalAbortSignal = metadata?.abortSignal;
        // Initialize cancellation token for the request before getClient() so the
        // client-initialization await is covered by the abort bridge and the
        // finally cleanup below.
        this.currentRequestCancellation = new vscode.CancellationTokenSource();
        const cancellationTokenSource = this.currentRequestCancellation;
        // Bridge the caller's abort signal (e.g. a task abort) into the request's
        // cancellation token: the VS Code LM API cannot carry an AbortSignal
        // directly, so cancellation is signalled to the host through the token.
        // The listener is kept in a named const and removed in the finally block
        // because { once: true } only detaches it when the signal actually aborts.
        let onExternalAbort;
        // Recorded separately from the token: cleanup also cancels the token, and a
        // host token's flag is not observable before its cancel settles, so the
        // token alone cannot always tell a caller's abort apart at a re-check point.
        let abortedByCaller = false;
        if (externalAbortSignal) {
            onExternalAbort = () => {
                abortedByCaller = true;
                cancellationTokenSource.cancel();
            };
            externalAbortSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
        // Accumulate the text and count at the end of the stream to reduce token counting overhead.
        let accumulatedText = "";
        // Only offered tools may be recovered; their schemas keep recovered parameters typed
        // rather than passing every value through as a string.
        const providedTools = (metadata?.tools ?? [])
            .filter((tool) => tool.type === "function")
            .filter((tool) => tool.function.name.length > 0);
        const providedToolSchemas = new Map(providedTools.map((tool) => [
            tool.function.name,
            tool.function.parameters,
        ]));
        const encodedToolAliases = new Map();
        for (const tool of providedTools) {
            const encodedName = sanitizeToolNameSurrogates(tool.function.name);
            // Raw names retain their schema and meaning even when another tool encodes to that name.
            if (!providedToolSchemas.has(encodedName)) {
                encodedToolAliases.set(encodedName, encodedToolAliases.has(encodedName) ? undefined : tool.function.name);
            }
        }
        for (const [encodedName, originalName] of encodedToolAliases) {
            if (originalName !== undefined) {
                providedToolSchemas.set(encodedName, providedToolSchemas.get(originalName));
            }
        }
        const salvageLeakedToolCalls = providedToolSchemas.size > 0;
        let salvageBuffer;
        let salvageCarry = "";
        let salvageCarryIsInvokeWhitespace = false;
        let salvagePrecedingText = [];
        const salvageScan = new QuotingScanState();
        let salvagedToolCallIndex = 0;
        const parseSalvage = (span) => {
            const drained = [];
            const { calls, leftoverText } = extractLeakedToolCallsWithState(span, providedToolSchemas, salvageScan);
            if (leftoverText) {
                drained.push({ type: "text", text: leftoverText });
            }
            for (const call of calls) {
                const originalName = encodedToolAliases.get(call.name) ?? call.name;
                console.warn("Zoo Code <Language Model API>: Recovered a tool call the model emitted as text instead of a structured tool call:", { name: originalName, params: Object.keys(call.input) });
                drained.push({
                    type: "tool_call",
                    id: `vscodelm-salvaged-${Date.now()}-${salvagedToolCallIndex++}`,
                    name: originalName,
                    arguments: JSON.stringify(call.input),
                });
            }
            return drained;
        };
        // Only EOF or a native call ends a text segment: even closed invokes cannot settle global
        // wrapper stripping or text-before-call ordering while more text may arrive. No size cap is safe.
        // Native boundaries finalize markup, but retain quote/wrapper state outside completed bodies.
        const flushSalvage = () => {
            if (!salvageLeakedToolCalls) {
                return [];
            }
            salvageScan.advance(salvagePrecedingText.join(""));
            salvagePrecedingText = [];
            if (!salvageBuffer) {
                const carried = salvageCarry;
                salvageCarry = "";
                salvageCarryIsInvokeWhitespace = false;
                salvageScan.advance(carried);
                return carried ? [{ type: "text", text: carried }] : [];
            }
            const buffered = salvageBuffer.join("");
            salvageBuffer = undefined;
            return parseSalvage(buffered);
        };
        try {
            // Fail fast if the caller already aborted before we even started: do not
            // initialize or invoke the host request for a cancelled request.
            if (externalAbortSignal?.aborted) {
                cancellationTokenSource.cancel();
                throw createAbortError(this.providerName);
            }
            const client = await this.getClient();
            // Re-check immediately after client initialization: the request-local token
            // may have been cancelled while getClient() was pending — either because the
            // external signal aborted (bridged into the token) or because a newer request
            // superseded this one and cancelled its token. Bail before counting input
            // tokens or invoking the host so no work happens for a cancelled request.
            // The token is the superset here: the bridge makes every external abort cancel it.
            if (abortedByCaller || cancellationTokenSource.token.isCancellationRequested) {
                cancellationTokenSource.cancel();
                throw createAbortError(this.providerName);
            }
            const modelInfo = this.getModel().info;
            // Process messages
            const cleanedMessages = messages.map((msg) => ({
                ...msg,
                content: this.cleanMessageContent(msg.content),
            }));
            this.assertRequestSupported(cleanedMessages, modelInfo);
            // Keep context-window trimming on OUR side. Copilot's backend trims an over-window request
            // without preserving tool_use/tool_result pairing, which orphans a tool_result and triggers a
            // 400 ("unexpected tool_use_id"). See truncateToolResultsToFitWindow.
            let lengthEstimatedInputTokens = 0;
            const budget = this.getMessagesBudget(systemPrompt, metadata);
            if (budget) {
                const { rawBudgetChars, toolSchemaChars } = budget;
                // A system prompt or tool schema large enough to consume the whole budget would leave a
                // non-positive budget, which disables trimming exactly when the request is most oversized.
                const messagesBudgetChars = Math.max(MIN_TOOL_RESULT_CHARS, rawBudgetChars);
                const { remainingChars } = truncateToolResultsToFitWindow(cleanedMessages, messagesBudgetChars);
                // Copilot undercounts tool results; report at least the length estimate.
                lengthEstimatedInputTokens = Math.ceil((remainingChars + systemPrompt.length + toolSchemaChars) / VSCODE_LM_BUDGET_CHARS_PER_TOKEN);
                // Shrinking tool_results cannot always reach the budget: each keeps MIN_TOOL_RESULT_CHARS,
                // and the excess may be non-tool content (a huge paste, tool_use inputs, or the system
                // prompt) that we must not touch. Dropping messages here would orphan a tool_result from
                // its tool_use — the exact 400 this guard exists to prevent — so fail loudly instead of
                // sending a request we already know is over the window.
                // Admission is judged against the RAW budget, not the clamped one: the clamp exists only
                // to keep trimming productive, so accepting up to it would send a request the window
                // genuinely cannot hold whenever the raw budget falls below MIN_TOOL_RESULT_CHARS.
                if (remainingChars > rawBudgetChars) {
                    // `status` is what makes checkContextWindowExceededError recognise this as a context
                    // -window failure; without it the task takes its generic retry path and re-sends the
                    // same over-window history instead of condensing.
                    throw Object.assign(new Error("Zoo Code <Language Model API>: The request is too large for this model's context window " +
                        `(estimated ${remainingChars.toLocaleString("en-US")} characters against a budget of ` +
                        `${Math.max(0, Math.floor(rawBudgetChars)).toLocaleString("en-US")}), and it cannot be reduced further without ` +
                        "breaking tool-call pairing. Condense the conversation or start a new task."), { status: CONTEXT_WINDOW_EXCEEDED_STATUS });
                }
            }
            // Convert Anthropic messages to VS Code LM messages
            const vsCodeLmMessages = [
                vscode.LanguageModelChatMessage.Assistant(sanitizeSurrogates(systemPrompt)),
                ...convertToVsCodeLmMessages(cleanedMessages, this.supportsImageInput(modelInfo)),
            ];
            // Calculate input tokens before starting the stream
            const totalInputTokens = await this.calculateTotalInputTokens(vsCodeLmMessages);
            // Re-check the request-local token after counting: the external signal may
            // have aborted while counting was in flight (bridged into the token) or a
            // newer request may have superseded this one and cancelled its token. Bail
            // before invoking the host so no work happens for a cancelled request. The
            // token is the superset here: the bridge makes every external abort cancel it.
            if (abortedByCaller || cancellationTokenSource.token.isCancellationRequested) {
                throw createAbortError(this.providerName);
            }
            this.assertWithinContextWindow(totalInputTokens, modelInfo);
            // Create the response stream with required options
            const requestOptions = {
                justification: `Zoo Code would like to use '${client.name}' from '${client.vendor}', Click 'Allow' to proceed.`,
                tools: convertToVsCodeLmTools(metadata?.tools ?? []),
            };
            const response = await client.sendRequest(vsCodeLmMessages, requestOptions, cancellationTokenSource.token);
            // Consume the stream and handle both text and tool call chunks
            for await (const chunk of response.stream) {
                // A late abort while consuming must stop the stream instead of
                // yielding stale chunks. The request-local token also covers local
                // supersession (a newer request cancels this one), which the external
                // signal alone cannot see.
                if (externalAbortSignal?.aborted || cancellationTokenSource.token.isCancellationRequested) {
                    throw createAbortError(this.providerName);
                }
                if (chunk instanceof vscode.LanguageModelTextPart) {
                    // Validate text part value
                    if (typeof chunk.value !== "string") {
                        console.warn("Zoo Code <Language Model API>: Invalid text part value received:", chunk.value);
                        continue;
                    }
                    accumulatedText += chunk.value;
                    // Fast path: when we didn't offer any tools there is nothing to salvage, so
                    // stream the text straight through exactly as before.
                    if (!salvageLeakedToolCalls) {
                        yield { type: "text", text: chunk.value };
                        continue;
                    }
                    if (salvageBuffer) {
                        salvageBuffer.push(chunk.value);
                        continue;
                    }
                    // An unfinished invoke can carry unlimited whitespace; do not rescan it for every chunk.
                    if (salvageCarryIsInvokeWhitespace && /^\s*$/.test(chunk.value)) {
                        salvageCarry += chunk.value;
                        continue;
                    }
                    salvageCarryIsInvokeWhitespace = false;
                    // Watch for the start of a leaked tool-call block, carrying a small tail across
                    // chunks so a marker split across chunk boundaries is still detected.
                    const combined = salvageCarry + chunk.value;
                    const markerMatch = combined.match(LEAKED_TOOL_CALL_START);
                    if (markerMatch) {
                        const before = combined.slice(0, markerMatch.index);
                        if (before) {
                            salvagePrecedingText.push(before);
                            yield { type: "text", text: before };
                        }
                        salvageBuffer = [combined.slice(markerMatch.index)];
                        salvageCarry = "";
                    }
                    else {
                        const carryLength = trailingPartialToolMarkerLength(combined);
                        const emit = carryLength > 0 ? combined.slice(0, combined.length - carryLength) : combined;
                        salvageCarry = carryLength > 0 ? combined.slice(combined.length - carryLength) : "";
                        salvageCarryIsInvokeWhitespace = /^<(?:antml:)?invoke\s+$/i.test(salvageCarry);
                        if (emit) {
                            salvagePrecedingText.push(emit);
                            yield { type: "text", text: emit };
                        }
                    }
                }
                else if (chunk instanceof vscode.LanguageModelToolCallPart) {
                    yield* flushSalvage();
                    try {
                        // Validate tool call parameters
                        if (!chunk.name || typeof chunk.name !== "string") {
                            console.warn("Zoo Code <Language Model API>: Invalid tool name received:", chunk.name);
                            continue;
                        }
                        if (!chunk.callId || typeof chunk.callId !== "string") {
                            console.warn("Zoo Code <Language Model API>: Invalid tool callId received:", chunk.callId);
                            continue;
                        }
                        // Ensure input is a valid object
                        if (!chunk.input || typeof chunk.input !== "object") {
                            console.warn("Zoo Code <Language Model API>: Invalid tool input received:", chunk.input);
                            continue;
                        }
                        // Log tool call for debugging
                        console.debug("Zoo Code <Language Model API>: Processing tool call:", {
                            name: chunk.name,
                            callId: chunk.callId,
                            inputSize: JSON.stringify(chunk.input).length,
                        });
                        // Yield native tool_call chunk when tools are provided
                        if (metadata?.tools?.length) {
                            const argumentsString = JSON.stringify(chunk.input);
                            accumulatedText += argumentsString;
                            yield {
                                type: "tool_call",
                                id: chunk.callId,
                                // Undo the declaration-time encoding; dispatch matches registry names.
                                name: decodeToolNameSurrogates(chunk.name),
                                arguments: argumentsString,
                            };
                        }
                    }
                    catch (error) {
                        console.error("Zoo Code <Language Model API>: Failed to process tool call:", error);
                        // Continue processing other chunks even if one fails
                        continue;
                    }
                }
                else {
                    console.warn("Zoo Code <Language Model API>: Unknown chunk type received:", chunk);
                }
            }
            // Guard against a quiet stream end after the request was aborted or superseded:
            // the in-loop check only fires when the host delivers another chunk, so a stream
            // that ends normally after cancellation would otherwise complete with partial
            // text and a usage chunk instead of rejecting with the canonical abort.
            // The guard runs before the salvage flush: an aborted request must not emit
            // any further content, and the per-request salvage state is moot once the
            // request is rejected.
            if (externalAbortSignal?.aborted || cancellationTokenSource.token.isCancellationRequested) {
                throw createAbortError(this.providerName);
            }
            // Flush any leaked tool-call recovery state accumulated during streaming.
            yield* flushSalvage();
            // Count tokens in the accumulated text after stream completion
            const totalOutputTokens = await this.internalCountTokens(accumulatedText);
            // internalCountTokens returns 0 on cancellation: re-check before reporting usage so an
            // abort landing during the count rejects with the contract AbortError instead of
            // completing normally with a zero-output usage chunk. The guard above the count runs
            // before the await and does not cover this window.
            if (externalAbortSignal?.aborted || cancellationTokenSource.token.isCancellationRequested) {
                throw createAbortError(this.providerName);
            }
            // Report final usage after stream completion
            yield {
                type: "usage",
                inputTokens: Math.max(totalInputTokens, lengthEstimatedInputTokens),
                outputTokens: totalOutputTokens,
            };
        }
        catch (error) {
            // When this request is already cancelled while getClient() was pending or
            // rejected — the external signal aborted (bridged into the token) or a
            // newer request superseded this one and cancelled its token — surface a
            // standard abort error instead of leaking the raw client-initialization
            // failure. completePrompt normalizes the same case through isAborted(),
            // which includes the token state; both methods follow that contract.
            if (externalAbortSignal?.aborted || cancellationTokenSource.token.isCancellationRequested) {
                throw createAbortError(this.providerName);
            }
            if (error instanceof vscode.CancellationError) {
                // The host rejected because the request was cancelled: either the
                // bridged external signal aborted or the user cancelled the request
                // in VS Code. Both are aborts, so surface the shared canonical error
                // instead of a hand-built copy.
                throw createAbortError(this.providerName);
            }
            if (error instanceof Error) {
                console.error("Zoo Code <Language Model API>: Stream error details:", {
                    message: error.message,
                    stack: error.stack,
                    name: error.name,
                });
                // Return original error if it's already an Error instance
                throw error;
            }
            else if (typeof error === "object" && error !== null) {
                // Handle error-like objects
                const errorDetails = JSON.stringify(error, null, 2);
                console.error("Zoo Code <Language Model API>: Stream error object:", errorDetails);
                throw new Error(`Zoo Code <Language Model API>: Response stream error: ${errorDetails}`);
            }
            else {
                // Fallback for unknown error types
                const errorMessage = String(error);
                console.error("Zoo Code <Language Model API>: Unknown stream error:", errorMessage);
                throw new Error(`Zoo Code <Language Model API>: Response stream error: ${errorMessage}`);
            }
        }
        finally {
            // Detach the abort bridge listener on every path (success, error, and
            // early consumer break); { once: true } alone would leak it when the
            // request completes without the signal ever aborting.
            if (externalAbortSignal && onExternalAbort) {
                externalAbortSignal.removeEventListener("abort", onExternalAbort);
            }
            // Cancel before disposing: VS Code's CancellationTokenSource.dispose()
            // frees resources without cancelling the token, so a premature consumer
            // closure (break/return) would otherwise leave the host request running and
            // consuming model quota. Cancel is idempotent, so this is a no-op on paths
            // where the token was already cancelled (aborted or timed-out request).
            cancellationTokenSource.cancel();
            // Dispose the request-local source. Clear the shared field only if it still
            // points at this request's source: a newer request may have replaced it, and
            // disposing the shared field here would cancel and dispose the newer request's
            // token.
            cancellationTokenSource.dispose();
            if (this.currentRequestCancellation === cancellationTokenSource) {
                this.currentRequestCancellation = null;
            }
        }
    }
    // Return model information based on the current client state
    getModel() {
        if (this.client) {
            // Validate client properties
            const requiredProps = {
                id: this.client.id,
                vendor: this.client.vendor,
                family: this.client.family,
                version: this.client.version,
                maxInputTokens: this.client.maxInputTokens,
            };
            // Log any missing properties for debugging
            for (const [prop, value] of Object.entries(requiredProps)) {
                if (!value && value !== 0) {
                    console.warn(`Zoo Code <Language Model API>: Client missing ${prop} property`);
                }
            }
            // Construct model ID using available information
            const modelParts = [this.client.vendor, this.client.family, this.client.version].filter(Boolean);
            const modelId = this.client.id || modelParts.join(SELECTOR_SEPARATOR);
            return { id: modelId, info: this.deriveModelInfo(this.client, modelId) };
        }
        // Fallback when no client is available
        const fallbackId = this.options.vsCodeLmModelSelector
            ? stringifyVsCodeLmModelSelector(this.options.vsCodeLmModelSelector)
            : providerIdentifiers.vscodeLm;
        console.debug("Zoo Code <Language Model API>: No client available, using fallback model info");
        return {
            id: fallbackId,
            info: {
                ...this.getFallbackModelInfo(),
                description: `VSCode Language Model (Fallback): ${fallbackId}`,
            },
        };
    }
    measureInputOverageChars(systemPrompt, messages, metadata) {
        const budget = this.getMessagesBudget(systemPrompt, metadata);
        return budget ? estimateMessagesChars(messages) - budget.rawBudgetChars : 0;
    }
    // Single admission budget shared by createMessage and measureInputOverageChars so they cannot disagree.
    getMessagesBudget(systemPrompt, metadata) {
        const contextWindowTokens = this.getCondenseContextWindow();
        if (!Number.isFinite(contextWindowTokens) || contextWindowTokens <= 0) {
            return undefined;
        }
        const toolSchemaChars = metadata?.tools ? JSON.stringify(metadata.tools).length : 0;
        const rawBudgetChars = contextWindowTokens * VSCODE_LM_INPUT_BUDGET_FRACTION * VSCODE_LM_BUDGET_CHARS_PER_TOKEN -
            systemPrompt.length -
            toolSchemaChars;
        return { rawBudgetChars, toolSchemaChars };
    }
    /**
     * Context window for auto-condense. The API's advertised `client.maxInputTokens` is far larger
     * than usable, so relying on it stops auto-condense from firing; measure against the curated
     * static table's `maxInputTokens` instead (the same value the bar uses). An unknown family (e.g.
     * a selector left over from a model dropped from the catalog) resolves to the default row rather
     * than the inflated live window; only a non-positive static `maxInputTokens` falls back to it.
     */
    getCondenseContextWindow() {
        const family = this.client?.family ?? this.options.vsCodeLmModelSelector?.family;
        const vendor = this.client?.vendor ?? this.options.vsCodeLmModelSelector?.vendor;
        const staticModel = getVscodeLlmModelInfo(family, vendor);
        if (staticModel && typeof staticModel.maxInputTokens === "number" && staticModel.maxInputTokens > 0) {
            return staticModel.maxInputTokens;
        }
        return this.getModel().info.contextWindow;
    }
    /** Request options for single-shot completions; the generic provider sends none. */
    getCompletionRequestOptions(_client) {
        return {};
    }
    async completePrompt(prompt, options) {
        // The VS Code LanguageModelChat API cannot carry an AbortSignal: sendRequest
        // only accepts a CancellationToken. Bridge the external signal and timeout
        // into a request-local CancellationTokenSource instead. Cancellation is
        // established before client initialization so the getClient() await is covered
        // by the timeout, the abort bridge, and the finally cleanup below.
        const tokenSource = new vscode.CancellationTokenSource();
        this.activeCompletionTokens.add(tokenSource);
        const externalAbortSignal = options?.abortSignal;
        // Apply the timeout only when the effective value (option, else the provider-wide
        // request timeout default) is positive: cancelling at once for a
        // zero/negative timeout would abort every such request immediately. Starting
        // the timer before getClient() means a timeout that fires during a slow client
        // lookup still cancels the request before any sendRequest call.
        let timeoutId;
        const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
        if (hasUsableTimeout(timeoutMs)) {
            // hasUsableTimeout/toSdkTimeoutMs own the "disabled" and non-finite semantics:
            // Node clamps large delays to 1 ms and rejects fractional ones, so only a
            // rounded, capped budget reaches setTimeout.
            timeoutId = setTimeout(() => tokenSource.cancel(), toSdkTimeoutMs(timeoutMs));
        }
        // Bridge the external abort signal: a pre-aborted signal cancels the token
        // immediately, otherwise a one-shot listener relays the abort to the host.
        let onAbort;
        if (externalAbortSignal) {
            if (externalAbortSignal.aborted) {
                tokenSource.cancel();
            }
            else {
                onAbort = () => tokenSource.cancel();
                externalAbortSignal.addEventListener("abort", onAbort, { once: true });
            }
        }
        // The request counts as aborted when the host-side token was cancelled
        // (timeout or bridged signal) or when the external signal itself aborted.
        const isAborted = () => tokenSource.token.isCancellationRequested === true || externalAbortSignal?.aborted === true;
        try {
            // Fail fast if the caller already aborted before we even started: do not
            // initialize or invoke the host request for a cancelled request.
            if (isAborted()) {
                throw createAbortError(this.providerName);
            }
            const client = await this.getClient();
            // Re-check after client initialization: the signal may have aborted (or the
            // timeout fired) while getClient() was pending. Bail before invoking the host
            // so a timeout that fired during a slow client lookup can never lead to a
            // sendRequest call.
            if (isAborted()) {
                throw createAbortError(this.providerName);
            }
            const response = await client.sendRequest([vscode.LanguageModelChatMessage.User(prompt)], this.getCompletionRequestOptions(client), tokenSource.token);
            let result = "";
            for await (const chunk of response.stream) {
                if (chunk instanceof vscode.LanguageModelTextPart) {
                    result += chunk.value;
                }
            }
            // Guard against a quiet completion after the request was aborted.
            if (isAborted()) {
                throw createAbortError(this.providerName);
            }
            return result;
        }
        catch (error) {
            // Report an aborted request (external signal, timeout, or host
            // cancellation) as a standard AbortError instead of a generic
            // completion error. A host CancellationError is treated as a cancellation
            // even if the token flag was not observed (e.g. the host cancelled the
            // request through the token without the flag being set).
            if (isAborted() || error instanceof vscode.CancellationError) {
                throw createAbortError(this.providerName);
            }
            if (error instanceof Error) {
                throw new Error(`VSCode LM completion error: ${error.message}`);
            }
            throw error;
        }
        finally {
            // clearTimeout(undefined) is a spec no-op, so clear unconditionally.
            clearTimeout(timeoutId);
            // { once: true } only detaches the listener when the signal actually
            // aborts, so remove it explicitly on every path.
            if (externalAbortSignal && onAbort) {
                externalAbortSignal.removeEventListener("abort", onAbort);
            }
            this.activeCompletionTokens.delete(tokenSource);
            tokenSource.dispose();
        }
    }
}
// Static blacklist of VS Code Language Model IDs that should be excluded from the model list e.g. because they will never work
export const VSCODE_LM_STATIC_BLACKLIST = ["claude-3.7-sonnet", "claude-3.7-sonnet-thought"];
export async function getVsCodeLmModels() {
    try {
        const models = (await vscode.lm.selectChatModels({})) || [];
        return models
            .filter((model) => !VSCODE_LM_STATIC_BLACKLIST.includes(model.id))
            .map((model) => ({
            id: model.id,
            vendor: model.vendor,
            family: model.family,
            version: model.version,
            name: model.name,
            maxInputTokens: model.maxInputTokens,
            modelInfo: getVsCodeLmModelInfo(model),
        }));
    }
    catch (error) {
        console.error(`Error fetching VS Code LM models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`);
        return [];
    }
}
//# sourceMappingURL=vscode-lm.js.map