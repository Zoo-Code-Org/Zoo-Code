import * as path from "path";
import * as vscode from "vscode";
import { formatResponse } from "../prompts/responses";
import { BaseTool } from "./BaseTool";
const MAX_DIAGNOSTICS_REPORTED = 100;
function maxVscodeSeverity(filter) {
    switch (filter) {
        case "error":
            return vscode.DiagnosticSeverity.Error;
        case "info":
            return vscode.DiagnosticSeverity.Information;
        case "hint":
            return vscode.DiagnosticSeverity.Hint;
        case "warning":
        default:
            return vscode.DiagnosticSeverity.Warning;
    }
}
function severityLabel(severity) {
    switch (severity) {
        case vscode.DiagnosticSeverity.Error:
            return "Error";
        case vscode.DiagnosticSeverity.Warning:
            return "Warning";
        case vscode.DiagnosticSeverity.Information:
            return "Info";
        case vscode.DiagnosticSeverity.Hint:
            return "Hint";
        default:
            return "Unknown";
    }
}
function isWithinDirectory(candidateAbs, baseAbs) {
    const rel = path.relative(path.resolve(baseAbs), path.resolve(candidateAbs));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
export class GetDiagnosticsTool extends BaseTool {
    name = "get_diagnostics";
    async execute(params, task, callbacks) {
        const { path: filterPath, severity } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            const cleanPath = filterPath?.trim() || undefined;
            if (cleanPath && task.rooIgnoreController && !task.rooIgnoreController.validateAccess(cleanPath)) {
                await task.say("rooignore_error", cleanPath);
                pushToolResult(formatResponse.rooIgnoreError(cleanPath));
                return;
            }
            const targetAbs = cleanPath ? path.resolve(task.cwd, cleanPath) : undefined;
            const isOutsideWorkspace = targetAbs ? !isWithinDirectory(targetAbs, task.cwd) : false;
            const payload = {
                tool: "getDiagnostics",
                path: cleanPath,
                severity: severity ?? "warning",
                isOutsideWorkspace,
            };
            const approved = await askApproval("tool", JSON.stringify(payload));
            if (!approved) {
                return;
            }
            const threshold = maxVscodeSeverity(severity);
            const rawEntries = vscode.languages.getDiagnostics();
            const formattedLines = [];
            let totalMatched = 0;
            for (const [uri, diagnostics] of rawEntries) {
                if (uri.scheme !== "file") {
                    continue;
                }
                const fileAbs = path.resolve(uri.fsPath);
                if (targetAbs) {
                    if (!isWithinDirectory(fileAbs, targetAbs) && fileAbs !== targetAbs) {
                        continue;
                    }
                }
                else if (!isWithinDirectory(fileAbs, task.cwd)) {
                    continue;
                }
                const relPath = path.relative(task.cwd, fileAbs) || path.basename(fileAbs);
                if (task.rooIgnoreController && !task.rooIgnoreController.validateAccess(relPath)) {
                    continue;
                }
                const filtered = diagnostics.filter((d) => d.severity <= threshold);
                for (const diag of filtered) {
                    totalMatched++;
                    if (formattedLines.length >= MAX_DIAGNOSTICS_REPORTED) {
                        continue;
                    }
                    const line = diag.range.start.line + 1;
                    const col = diag.range.start.character + 1;
                    const src = diag.source ? ` [${diag.source}]` : "";
                    const code = typeof diag.code === "object" && diag.code !== null
                        ? ` (${String(diag.code.value ?? "")})`
                        : diag.code !== undefined
                            ? ` (${String(diag.code)})`
                            : "";
                    formattedLines.push(`- ${relPath}:${line}:${col} [${severityLabel(diag.severity)}]${src}${code}: ${diag.message}`);
                }
            }
            if (totalMatched === 0) {
                pushToolResult(`No diagnostics at severity '${severity ?? "warning"}' or higher${cleanPath ? ` for ${cleanPath}` : ""}.`);
                return;
            }
            const truncNote = totalMatched > MAX_DIAGNOSTICS_REPORTED
                ? `\n\n(Showing ${MAX_DIAGNOSTICS_REPORTED} of ${totalMatched} diagnostics)`
                : "";
            pushToolResult(`Diagnostics (${totalMatched}):\n\n${formattedLines.join("\n")}${truncNote}`);
        }
        catch (error) {
            task.recordToolError("get_diagnostics");
            task.didToolFailInCurrentTurn = true;
            await handleError("reading diagnostics", error);
        }
    }
    async handlePartial(task, block) {
        const payload = {
            tool: "getDiagnostics",
            path: block.nativeArgs?.path ?? block.params.path ?? undefined,
            severity: block.nativeArgs?.severity ?? block.params.severity ?? undefined,
        };
        await task.ask("tool", JSON.stringify(payload), block.partial).catch(() => { });
    }
}
export const getDiagnosticsTool = new GetDiagnosticsTool();
//# sourceMappingURL=GetDiagnosticsTool.js.map