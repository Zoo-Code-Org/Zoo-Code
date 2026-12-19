import * as path from "path";
import * as vscode from "vscode";
import { formatResponse } from "../prompts/responses";
import { BaseTool } from "./BaseTool";
const POSITIONAL_ACTIONS = new Set([
    "definition",
    "references",
    "hover",
    "incoming_calls",
    "outgoing_calls",
]);
const MAX_LOCATIONS = 50;
const MAX_SYMBOLS = 100;
function isWithinWorkspace(candidateAbs, workspaceRoot) {
    const rel = path.relative(path.resolve(workspaceRoot), path.resolve(candidateAbs));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
function normalizeLocations(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }
    const result = [];
    for (const item of raw) {
        if ("targetUri" in item && item.targetUri) {
            result.push({
                uri: item.targetUri,
                range: item.targetSelectionRange ?? item.targetRange,
            });
        }
        else if ("uri" in item && item.uri && item.range) {
            result.push({ uri: item.uri, range: item.range });
        }
    }
    return result;
}
function formatSymbolKind(kind) {
    return vscode.SymbolKind[kind] ?? String(kind);
}
function formatHoverContent(item) {
    if (typeof item === "string")
        return item;
    if (item && typeof item === "object" && "value" in item) {
        const raw = item.value;
        const lang = item.language;
        if (typeof raw === "string") {
            return typeof lang === "string" && lang ? `\`\`\`${lang}\n${raw}\n\`\`\`` : raw;
        }
    }
    return "";
}
function flattenDocumentSymbols(symbols, relPath, prefix = "", out = []) {
    for (const sym of symbols) {
        if (out.length >= MAX_SYMBOLS) {
            break;
        }
        if ("children" in sym) {
            const line = sym.selectionRange.start.line + 1;
            const fullName = prefix ? `${prefix}.${sym.name}` : sym.name;
            out.push(`- ${fullName} (${formatSymbolKind(sym.kind)}) — ${relPath}:${line}`);
            if (sym.children?.length) {
                flattenDocumentSymbols(sym.children, relPath, fullName, out);
            }
        }
        else if ("location" in sym && sym.location) {
            const line = sym.location.range.start.line + 1;
            out.push(`- ${sym.name} (${formatSymbolKind(sym.kind)}) — ${relPath}:${line}`);
        }
    }
    return out;
}
export class CodeNavigationTool extends BaseTool {
    name = "code_navigation";
    async execute(params, task, callbacks) {
        const { action, path: rawPath, line, character, query } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            const cleanPath = rawPath?.trim() || undefined;
            const cleanQuery = query?.trim() || undefined;
            if (POSITIONAL_ACTIONS.has(action) && !cleanPath) {
                pushToolResult(await task.sayAndCreateMissingParamError("code_navigation", "path"));
                return;
            }
            if (POSITIONAL_ACTIONS.has(action) && (typeof line !== "number" || line < 1)) {
                task.consecutiveMistakeCount++;
                task.recordToolError("code_navigation");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError(`'${action}' requires a valid 1-based 'line' integer.`));
                return;
            }
            if (action === "symbols" && !cleanPath && !cleanQuery) {
                task.consecutiveMistakeCount++;
                task.recordToolError("code_navigation");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError("'symbols' requires either 'path' (file outline) or 'query' (workspace search)."));
                return;
            }
            if (cleanPath && task.rooIgnoreController && !task.rooIgnoreController.validateAccess(cleanPath)) {
                await task.say("rooignore_error", cleanPath);
                pushToolResult(formatResponse.rooIgnoreError(cleanPath));
                return;
            }
            const targetAbs = cleanPath ? path.resolve(task.cwd, cleanPath) : undefined;
            const isOutsideWorkspace = targetAbs ? !isWithinWorkspace(targetAbs, task.cwd) : false;
            const payload = {
                tool: "codeNavigation",
                action,
                path: cleanPath,
                lineNumber: line ?? undefined,
                query: cleanQuery,
                isOutsideWorkspace,
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            if (action === "symbols" && !cleanPath && cleanQuery) {
                const rawSymbols = (await vscode.commands.executeCommand("vscode.executeWorkspaceSymbolProvider", cleanQuery));
                const lines = [];
                for (const sym of rawSymbols ?? []) {
                    if (sym.location.uri.scheme !== "file")
                        continue;
                    const abs = sym.location.uri.fsPath;
                    if (!isWithinWorkspace(abs, task.cwd))
                        continue;
                    const rel = path.relative(task.cwd, abs);
                    if (task.rooIgnoreController && !task.rooIgnoreController.validateAccess(rel))
                        continue;
                    lines.push(`- ${sym.name} (${formatSymbolKind(sym.kind)}) — ${rel}:${sym.location.range.start.line + 1}`);
                    if (lines.length >= MAX_SYMBOLS)
                        break;
                }
                pushToolResult(lines.length > 0
                    ? `Workspace symbols matching "${cleanQuery}":\n\n${lines.join("\n")}`
                    : `No workspace symbols found matching "${cleanQuery}".`);
                return;
            }
            const uri = vscode.Uri.file(targetAbs);
            if (action === "symbols") {
                const rawSymbols = (await vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", uri));
                const rel = path.relative(task.cwd, targetAbs) || path.basename(targetAbs);
                const lines = flattenDocumentSymbols(rawSymbols ?? [], rel);
                pushToolResult(lines.length > 0
                    ? `Document symbols in ${rel}:\n\n${lines.join("\n")}`
                    : `No symbols returned by language server for ${rel}.`);
                return;
            }
            const position = new vscode.Position(Math.max(0, Math.floor(line) - 1), Math.max(0, Math.floor(character ?? 1) - 1));
            if (action === "hover") {
                const hovers = (await vscode.commands.executeCommand("vscode.executeHoverProvider", uri, position));
                const parts = [];
                for (const hover of hovers ?? []) {
                    for (const content of hover.contents ?? []) {
                        const formattedHover = formatHoverContent(content).trim();
                        if (formattedHover)
                            parts.push(formattedHover);
                    }
                }
                const combined = parts.join("\n\n---\n\n").slice(0, 8_000);
                pushToolResult(combined
                    ? `Hover info at ${cleanPath}:${line}:${character ?? 1}:\n\n${combined}`
                    : `No hover information available at ${cleanPath}:${line}:${character ?? 1}.`);
                return;
            }
            if (action === "incoming_calls" || action === "outgoing_calls") {
                const items = (await vscode.commands.executeCommand("vscode.prepareCallHierarchy", uri, position));
                if (!items || items.length === 0) {
                    pushToolResult(`No call hierarchy symbol found at ${cleanPath}:${line}:${character ?? 1}.`);
                    return;
                }
                const providerCmd = action === "incoming_calls" ? "vscode.provideIncomingCalls" : "vscode.provideOutgoingCalls";
                const formattedCalls = [];
                for (const item of items.slice(0, 3)) {
                    const rawCalls = (await vscode.commands.executeCommand(providerCmd, item));
                    for (const call of rawCalls ?? []) {
                        const targetItem = action === "incoming_calls" ? call.from : call.to;
                        if (!targetItem || targetItem.uri.scheme !== "file")
                            continue;
                        const abs = targetItem.uri.fsPath;
                        if (!isWithinWorkspace(abs, task.cwd))
                            continue;
                        const rel = path.relative(task.cwd, abs);
                        if (task.rooIgnoreController && !task.rooIgnoreController.validateAccess(rel))
                            continue;
                        const callLine = targetItem.selectionRange.start.line + 1;
                        formattedCalls.push(`- ${targetItem.name} (${formatSymbolKind(targetItem.kind)}) — ${rel}:${callLine}`);
                        if (formattedCalls.length >= MAX_LOCATIONS)
                            break;
                    }
                    if (formattedCalls.length >= MAX_LOCATIONS)
                        break;
                }
                const heading = action === "incoming_calls" ? "Incoming callers" : "Outgoing callees";
                pushToolResult(formattedCalls.length > 0
                    ? `${heading} (${formattedCalls.length}):\n\n${formattedCalls.join("\n")}`
                    : `No ${heading.toLowerCase()} found for ${cleanPath}:${line}:${character ?? 1}.`);
                return;
            }
            const command = action === "definition" ? "vscode.executeDefinitionProvider" : "vscode.executeReferenceProvider";
            const rawLocations = (await vscode.commands.executeCommand(command, uri, position));
            const normalized = normalizeLocations(rawLocations);
            const formatted = [];
            for (const loc of normalized) {
                if (loc.uri.scheme !== "file")
                    continue;
                const abs = loc.uri.fsPath;
                if (!isWithinWorkspace(abs, task.cwd))
                    continue;
                const rel = path.relative(task.cwd, abs);
                if (task.rooIgnoreController && !task.rooIgnoreController.validateAccess(rel))
                    continue;
                formatted.push(`- ${rel}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`);
                if (formatted.length >= MAX_LOCATIONS)
                    break;
            }
            const title = action === "definition" ? "Definitions" : "References";
            pushToolResult(formatted.length > 0
                ? `${title} (${formatted.length}):\n\n${formatted.join("\n")}`
                : `No ${title.toLowerCase()} found at ${cleanPath}:${line}:${character ?? 1}.`);
        }
        catch (error) {
            task.recordToolError("code_navigation");
            task.didToolFailInCurrentTurn = true;
            await handleError("navigating code via LSP", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "codeNavigation",
            action: block.nativeArgs?.action ?? block.params.action,
            path: block.nativeArgs?.path ?? block.params.path ?? undefined,
            lineNumber: block.nativeArgs?.line ?? undefined,
            query: block.nativeArgs?.query ?? block.params.query ?? undefined,
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const codeNavigationTool = new CodeNavigationTool();
//# sourceMappingURL=CodeNavigationTool.js.map