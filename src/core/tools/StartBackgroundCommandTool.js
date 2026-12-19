import * as fs from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";
import { DEFAULT_TERMINAL_SANDBOX_ENABLED } from "@roo-code/types";
import { isBlanketDenyEngaged } from "../task/Task";
import { formatResponse } from "../prompts/responses";
import { unescapeHtmlEntities } from "../../utils/text-normalization";
import { BackgroundCommandManager } from "../../services/command/BackgroundCommandManager";
import { prepareSandboxedCommand } from "../../services/command/TerminalSandbox";
import { t } from "../../i18n";
import { BaseTool } from "./BaseTool";
function isWithinWorkspace(candidateAbs, workspaceRoot) {
    const rel = path.relative(path.resolve(workspaceRoot), path.resolve(candidateAbs));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
export class StartBackgroundCommandTool extends BaseTool {
    name = "start_background_command";
    async execute(params, task, callbacks) {
        const { command, cwd: customCwd } = params;
        const { askApproval, handleError, pushToolResult } = callbacks;
        try {
            const normalizedCommand = command ? unescapeHtmlEntities(command).trim() : "";
            if (!normalizedCommand) {
                task.consecutiveMistakeCount++;
                task.recordToolError("start_background_command");
                task.didToolFailInCurrentTurn = true;
                pushToolResult(await task.sayAndCreateMissingParamError("start_background_command", "command"));
                return;
            }
            if (task.rooIgnoreController) {
                const ignoredFile = task.rooIgnoreController.validateCommand(normalizedCommand);
                if (ignoredFile) {
                    await task.say("rooignore_error", ignoredFile);
                    pushToolResult(formatResponse.rooIgnoreError(ignoredFile));
                    return;
                }
            }
            const lexicalCwd = customCwd?.trim() ? path.resolve(task.cwd, customCwd.trim()) : task.cwd;
            if (!isWithinWorkspace(lexicalCwd, task.cwd)) {
                task.didToolFailInCurrentTurn = true;
                pushToolResult(formatResponse.toolError(`Working directory '${lexicalCwd}' escapes workspace root.`));
                return;
            }
            const workingDirectory = await fs.realpath(lexicalCwd);
            if (vscode.env.remoteName === undefined) {
                const realWorkspace = await fs.realpath(task.cwd).catch(() => task.cwd);
                if (!isWithinWorkspace(workingDirectory, realWorkspace)) {
                    task.didToolFailInCurrentTurn = true;
                    pushToolResult(formatResponse.toolError(`Working directory '${lexicalCwd}' escapes workspace root.`));
                    return;
                }
            }
            const provider = task.providerRef.deref();
            let dcgDecision;
            if (provider?.contextProxy.getValue("destructiveCommandGuardEnabled") === true) {
                const { ensureDcgInstalled, runDcg } = await import("../../services/destructive-command-guard");
                const binaryPath = await ensureDcgInstalled(provider.context.globalStorageUri.fsPath);
                if (!binaryPath) {
                    throw new Error(t("common:errors.destructiveCommandGuard.unavailable"));
                }
                dcgDecision = await runDcg(binaryPath, normalizedCommand, workingDirectory);
                if (dcgDecision.decision === "deny") {
                    await task.say("error", dcgDecision.reason ??
                        `Blocked by destructive command guard (${dcgDecision.ruleId ?? "policy"})`);
                }
            }
            const providerState = await provider?.getState();
            const blanketAutoDeny = isBlanketDenyEngaged(providerState);
            const sandboxPreview = prepareSandboxedCommand(normalizedCommand, {
                enabled: providerState?.terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED,
                allowNetwork: providerState?.terminalSandboxAllowNetwork ?? true,
                writablePaths: providerState?.terminalSandboxWritablePaths,
                allowedHosts: providerState?.terminalSandboxAllowedHosts,
                cwd: workingDirectory,
            });
            const isProtectedAsk = (dcgDecision !== undefined && dcgDecision.decision === "deny" && !blanketAutoDeny) ||
                (sandboxPreview.requiresConfirmation && !blanketAutoDeny);
            let didApprove;
            if (dcgDecision === undefined) {
                didApprove = await askApproval("command", normalizedCommand, undefined, false, {
                    commandCwd: workingDirectory,
                });
            }
            else if (dcgDecision.decision === "allow" || blanketAutoDeny) {
                didApprove = await askApproval("command", normalizedCommand, undefined, false, {
                    dcgDecision,
                    commandCwd: workingDirectory,
                });
            }
            else {
                didApprove = await askApproval("command", normalizedCommand, undefined, isProtectedAsk, {
                    commandCwd: workingDirectory,
                });
            }
            if (!didApprove) {
                return;
            }
            const freshState = await provider?.getState();
            const freshSandbox = prepareSandboxedCommand(normalizedCommand, {
                enabled: freshState?.terminalSandboxEnabled ?? DEFAULT_TERMINAL_SANDBOX_ENABLED,
                allowNetwork: freshState?.terminalSandboxAllowNetwork ?? true,
                writablePaths: freshState?.terminalSandboxWritablePaths,
                allowedHosts: freshState?.terminalSandboxAllowedHosts,
                cwd: workingDirectory,
            });
            const started = BackgroundCommandManager.getInstance().start({
                taskId: task.taskId,
                command: freshSandbox.wrappedCommand,
                displayCommand: normalizedCommand,
                cwd: workingDirectory,
            });
            pushToolResult(`Background process started.\nprocess_id: ${started.id}${started.pid ? `\npid: ${started.pid}` : ""}\ncwd: ${started.cwd}\ncommand: ${started.command}\nUse read_background_output to inspect logs or stop_background_command to terminate it.`);
        }
        catch (error) {
            task.recordToolError("start_background_command");
            task.didToolFailInCurrentTurn = true;
            await handleError("starting background command", error);
        }
    }
    async handlePartial(task, block) {
        const cmd = block.nativeArgs?.command ?? block.params.command ?? "";
        await task.ask("command", cmd, block.partial).catch(() => { });
    }
}
export const startBackgroundCommandTool = new StartBackgroundCommandTool();
//# sourceMappingURL=StartBackgroundCommandTool.js.map