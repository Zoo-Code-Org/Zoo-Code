import * as vscode from "vscode";
import { arePathsEqual } from "../../utils/path";
import { TerminalProcess } from "./TerminalProcess";
import { Terminal } from "./Terminal";
import { ExecaTerminal } from "./ExecaTerminal";
import { ShellIntegrationManager } from "./ShellIntegrationManager";
// Although vscode.window.terminals provides a list of all open terminals,
// there's no way to know whether they're busy or not (exitStatus does not
// provide useful information for most commands). In order to prevent creating
// too many terminals, we need to keep track of terminals through the life of
// the extension, as well as session specific terminals for the life of a task
// (to get latest unretrieved output).
// Since we have promises keeping track of terminal processes, we get the added
// benefit of keep track of busy terminals even after a task is closed.
export class TerminalRegistry {
    static terminals = [];
    static nextTerminalId = 1;
    static disposables = [];
    static isInitialized = false;
    static initialize() {
        if (this.isInitialized) {
            throw new Error("TerminalRegistry.initialize() should only be called once");
        }
        this.isInitialized = true;
        // TODO: This initialization code is VSCode specific, and therefore
        // should probably live elsewhere.
        // Register handler for terminal close events to clean up temporary
        // directories.
        const closeDisposable = vscode.window.onDidCloseTerminal((vsceTerminal) => {
            const terminal = this.getTerminalByVSCETerminal(vsceTerminal);
            if (terminal) {
                ShellIntegrationManager.zshCleanupTmpDir(terminal.id);
            }
        });
        this.disposables.push(closeDisposable);
        try {
            const startDisposable = vscode.window.onDidStartTerminalShellExecution?.(async (e) => {
                const terminal = this.getTerminalByVSCETerminal(e.terminal);
                console.info("[onDidStartTerminalShellExecution]", {
                    command: e.execution?.commandLine?.value,
                    terminalId: terminal?.id,
                });
                if (terminal instanceof Terminal) {
                    // Always call read() from this event — it fires when VSCode's shell
                    // integration confirms the command has actually started, which is the
                    // earliest point at which read() will reliably capture output. Calling
                    // read() earlier (e.g. immediately after executeCommand()) creates a
                    // stream window that misses data on cold terminals where the shell
                    // hasn't started yet: VSCode doesn't buffer retroactively.
                    //
                    // Guard: only set the stream for the execution we own. Stale start
                    // events for a previous execution on the same reused terminal must
                    // not overwrite the current command's stream.
                    const process = terminal.process;
                    const isOwnExecution = !(process instanceof TerminalProcess) ||
                        // Allow undefined only when the process hasn't started yet (cold
                        // terminal: process is assigned but run() hasn't called executeCommand).
                        // Once isHot is true, ownExecution is always set — a stale start
                        // event on a reused terminal must match exactly.
                        (!process.isHot && process.ownExecution === undefined) ||
                        process.ownExecution === e.execution;
                    if (!isOwnExecution) {
                        console.info("[TerminalRegistry] Ignoring onDidStartTerminalShellExecution for a different execution", { terminalId: terminal.id });
                        return;
                    }
                    const stream = e.execution.read();
                    terminal.setActiveStream(stream);
                    // Only mark busy when there is a live process to clear it later.
                    // If the end event already fired (early-completion race), process is
                    // undefined and setActiveStream returned early — setting busy here would
                    // leave the terminal stuck busy with nothing to clear it.
                    if (terminal.process) {
                        terminal.busy = true;
                    }
                }
                else {
                    console.error("[onDidStartTerminalShellExecution] Shell execution started, but not from a Roo-registered terminal:", e);
                }
            });
            if (startDisposable) {
                this.disposables.push(startDisposable);
            }
            const endDisposable = vscode.window.onDidEndTerminalShellExecution?.(async (e) => {
                const terminal = this.getTerminalByVSCETerminal(e.terminal);
                const process = terminal?.process;
                const exitDetails = TerminalProcess.interpretExitCode(e.exitCode);
                console.info("[onDidEndTerminalShellExecution]", {
                    command: e.execution?.commandLine?.value,
                    terminalId: terminal?.id,
                    ...exitDetails,
                });
                if (!terminal) {
                    console.error("[onDidEndTerminalShellExecution] Shell execution ended, but not from a Roo-registered terminal:", e);
                    return;
                }
                if (terminal instanceof Terminal && terminal.activeShellExecution === e.execution) {
                    terminal.activeShellExecution = undefined;
                }
                // Guard against a late end event for an execution that has already been
                // superseded on this terminal. This can happen when a process self-finalizes
                // after TerminalProcess's own D-marker grace period elapses without ever
                // seeing this event (see TerminalProcess.ts's finalize()): the terminal gets
                // reused for a new command before VSCode's stale event for the OLD command
                // finally arrives. Without this check, that stale event would call
                // shellExecutionComplete() on whatever process/exit-code tracking is
                // currently attached -- the NEW command's -- corrupting its state instead of
                // being a harmless no-op for the command it actually belongs to.
                const isStaleExecution = process instanceof TerminalProcess &&
                    process.ownExecution !== undefined &&
                    process.ownExecution !== e.execution;
                if (isStaleExecution) {
                    console.info("[TerminalRegistry] Ignoring stale onDidEndTerminalShellExecution for a superseded execution", { terminalId: terminal.id, exitCode: e.exitCode });
                    return;
                }
                if (!terminal.running) {
                    // The end event can arrive before setActiveStream() has set
                    // running=true (race between the global VS Code event and the
                    // synchronous call in TerminalProcess.run). If a process is
                    // waiting for completion, deliver the signal so it doesn't
                    // hang forever. See #489 / #622.
                    if (process) {
                        console.info("[TerminalRegistry] End event arrived before running=true (race); delivering completion signal", { terminalId: terminal.id, exitCode: e.exitCode });
                        terminal.shellExecutionComplete(exitDetails);
                    }
                    else {
                        terminal.busy = false;
                    }
                    return;
                }
                if (!process) {
                    console.error("[TerminalRegistry] Shell execution end event received on running terminal, but process is undefined:", { terminalId: terminal.id, exitCode: e.exitCode });
                    return;
                }
                // Signal completion to any waiting processes.
                terminal.shellExecutionComplete(exitDetails);
            });
            if (endDisposable) {
                this.disposables.push(endDisposable);
            }
        }
        catch (error) {
            console.error("[TerminalRegistry] Error setting up shell execution handlers:", error);
        }
    }
    static createTerminal(cwd, provider) {
        let newTerminal;
        if (provider === "vscode") {
            newTerminal = new Terminal(this.nextTerminalId++, undefined, cwd);
        }
        else {
            newTerminal = new ExecaTerminal(this.nextTerminalId++, cwd);
        }
        this.terminals.push(newTerminal);
        return newTerminal;
    }
    /**
     * Gets an existing terminal or creates a new one for the given working
     * directory.
     *
     * @param cwd The working directory path
     * @param taskId Optional task ID to associate with the terminal
     * @returns A Terminal instance
     */
    static async getOrCreateTerminal(cwd, taskId, provider = "vscode") {
        const terminals = this.getAllTerminals();
        const reuseKey = provider === "vscode" ? Terminal.getReuseKey() : provider;
        let terminal;
        // First priority: Find a terminal already assigned to this task with
        // matching directory.
        if (taskId) {
            terminal = terminals.find((t) => {
                if (t.busy || t.taskId !== taskId || t.provider !== provider || t.reuseKey !== reuseKey) {
                    return false;
                }
                const terminalCwd = t.getCurrentWorkingDirectory();
                if (!terminalCwd) {
                    return false;
                }
                return arePathsEqual(vscode.Uri.file(cwd).fsPath, terminalCwd);
            });
        }
        // Second priority: Find any available terminal with matching directory.
        if (!terminal) {
            terminal = terminals.find((t) => {
                if (t.busy || t.provider !== provider || t.reuseKey !== reuseKey) {
                    return false;
                }
                const terminalCwd = t.getCurrentWorkingDirectory();
                if (!terminalCwd) {
                    return false;
                }
                return arePathsEqual(vscode.Uri.file(cwd).fsPath, terminalCwd);
            });
        }
        // If no suitable terminal found, create a new one.
        if (!terminal) {
            terminal = this.createTerminal(cwd, provider);
        }
        terminal.taskId = taskId;
        return terminal;
    }
    /**
     * Gets unretrieved output from a terminal process.
     *
     * @param id The terminal ID
     * @returns The unretrieved output as a string, or empty string if terminal not found
     */
    static getUnretrievedOutput(id) {
        return this.getTerminalById(id)?.getUnretrievedOutput() ?? "";
    }
    /**
     * Checks if a terminal process is "hot" (recently active).
     *
     * @param id The terminal ID
     * @returns True if the process is hot, false otherwise
     */
    static isProcessHot(id) {
        return this.getTerminalById(id)?.process?.isHot ?? false;
    }
    /**
     * Gets terminals filtered by busy state and optionally by task id.
     *
     * @param busy Whether to get busy or non-busy terminals
     * @param taskId Optional task ID to filter terminals by
     * @returns Array of Terminal objects
     */
    static getTerminals(busy, taskId) {
        return this.getAllTerminals().filter((t) => {
            // Filter by busy state.
            if (t.busy !== busy) {
                return false;
            }
            // If taskId is provided, also filter by taskId.
            if (taskId !== undefined && t.taskId !== taskId) {
                return false;
            }
            return true;
        });
    }
    /**
     * Gets background terminals (taskId undefined) that have unretrieved output
     * or are still running.
     *
     * @param busy Whether to get busy or non-busy terminals
     * @returns Array of Terminal objects
     */
    static getBackgroundTerminals(busy) {
        return this.getAllTerminals().filter((t) => {
            // Only get background terminals (taskId undefined).
            if (t.taskId !== undefined) {
                return false;
            }
            // If busy is undefined, return all background terminals.
            if (busy === undefined) {
                return t.getProcessesWithOutput().length > 0 || t.process?.hasUnretrievedOutput();
            }
            // Filter by busy state.
            return t.busy === busy;
        });
    }
    static cleanup() {
        // Clean up all temporary directories.
        ShellIntegrationManager.clear();
        this.disposables.forEach((disposable) => disposable.dispose());
        this.disposables = [];
    }
    /**
     * Disposes all idle (non-busy) VS Code terminals so they are not reused
     * after a shell profile change. Busy terminals are left untouched.
     */
    static closeIdleTerminals() {
        this.terminals = this.terminals.filter((t) => {
            if (t.busy || !(t instanceof Terminal)) {
                return true;
            }
            t.terminal.dispose();
            ShellIntegrationManager.zshCleanupTmpDir(t.id);
            return false;
        });
    }
    /**
     * Releases all terminals associated with a task.
     *
     * @param taskId The task ID
     */
    static releaseTerminalsForTask(taskId) {
        this.terminals.forEach((terminal) => {
            if (terminal.taskId === taskId) {
                // #245: If the terminal is still executing a command when its task is torn
                // down (user pressed cancel ✕, or the task was switched/removed), abort the
                // process. Otherwise the command keeps running orphaned and the terminal stays
                // stuck "busy" — the cancel-doesn't-terminate bug. abort() is safe when idle
                // (Ctrl+C is gated on an active stream; Execa abort is idempotent).
                if (terminal.busy) {
                    try {
                        terminal.process?.abort();
                    }
                    catch (error) {
                        console.error(`[TerminalRegistry] Error aborting process for terminal ${terminal.id} on release:`, error);
                    }
                }
                terminal.taskId = undefined;
            }
        });
    }
    static getAllTerminals() {
        this.terminals = this.terminals.filter((t) => !t.isClosed());
        return this.terminals;
    }
    static getTerminalById(id) {
        const terminal = this.terminals.find((t) => t.id === id);
        if (terminal?.isClosed()) {
            this.removeTerminal(id);
            return undefined;
        }
        return terminal;
    }
    /**
     * Gets a terminal by its VSCode terminal instance
     * @param terminal The VSCode terminal instance
     * @returns The Terminal object, or undefined if not found
     */
    static getTerminalByVSCETerminal(vsceTerminal) {
        const found = this.terminals.find((t) => t instanceof Terminal && t.terminal === vsceTerminal);
        if (found?.isClosed()) {
            this.removeTerminal(found.id);
            return undefined;
        }
        return found;
    }
    static removeTerminal(id) {
        ShellIntegrationManager.zshCleanupTmpDir(id);
        this.terminals = this.terminals.filter((t) => t.id !== id);
    }
}
//# sourceMappingURL=TerminalRegistry.js.map