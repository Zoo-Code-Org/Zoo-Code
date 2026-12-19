import * as crypto from "crypto";
import { spawn } from "child_process";
const MAX_ACTIVE_PROCESSES_PER_TASK = 5;
const MAX_FINISHED_PROCESSES_PER_TASK = 15;
const MAX_OUTPUT_CHARS = 64 * 1024;
function getShellSpec(command) {
    if (process.platform === "win32") {
        return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
    }
    return { file: process.env.SHELL || "/bin/bash", args: ["-c", command] };
}
function killProcessTree(proc, signal) {
    try {
        if (process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
            process.kill(-proc.pid, signal);
            return;
        }
    }
    catch {
        // Fall back to direct child.kill when process group kill isn't applicable.
    }
    try {
        proc.child.kill(signal);
    }
    catch {
        // ignore
    }
}
export class BackgroundCommandManager {
    static instance;
    tasks = new Map();
    static getInstance() {
        if (!this.instance) {
            this.instance = new BackgroundCommandManager();
        }
        return this.instance;
    }
    getTaskMap(taskId) {
        let map = this.tasks.get(taskId);
        if (!map) {
            map = new Map();
            this.tasks.set(taskId, map);
        }
        return map;
    }
    appendOutput(proc, chunk) {
        if (!chunk)
            return;
        proc.output += chunk;
        if (proc.output.length > MAX_OUTPUT_CHARS) {
            const excess = proc.output.length - MAX_OUTPUT_CHARS;
            proc.output = proc.output.slice(excess);
            proc.truncatedBytes += excess;
        }
    }
    start(options) {
        const taskMap = this.getTaskMap(options.taskId);
        const runningCount = Array.from(taskMap.values()).filter((p) => p.status === "running").length;
        if (runningCount >= MAX_ACTIVE_PROCESSES_PER_TASK) {
            throw new Error(`Maximum active background commands (${MAX_ACTIVE_PROCESSES_PER_TASK}) reached for this task. Stop an existing process first.`);
        }
        const id = `bg-${crypto.randomUUID().slice(0, 8)}`;
        const { file, args } = getShellSpec(options.command);
        const child = spawn(file, args, {
            cwd: options.cwd,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
        });
        const managed = {
            id,
            taskId: options.taskId,
            command: options.displayCommand ?? options.command,
            cwd: options.cwd,
            pid: child.pid,
            status: "running",
            exitCode: null,
            startedAt: Date.now(),
            output: "",
            truncatedBytes: 0,
            child,
        };
        child.stdout.on("data", (buf) => {
            this.appendOutput(managed, buf.toString("utf8"));
        });
        child.stderr.on("data", (buf) => {
            this.appendOutput(managed, buf.toString("utf8"));
        });
        child.on("close", (code) => {
            if (managed.status === "running") {
                managed.status = "exited";
            }
            managed.exitCode = code;
        });
        child.on("error", (err) => {
            this.appendOutput(managed, `\n[process error] ${err.message}\n`);
            if (managed.status === "running") {
                managed.status = "exited";
            }
        });
        taskMap.set(id, managed);
        const finished = Array.from(taskMap.values()).filter((p) => p.status !== "running");
        if (finished.length > MAX_FINISHED_PROCESSES_PER_TASK) {
            finished.sort((a, b) => a.startedAt - b.startedAt);
            for (const stale of finished.slice(0, finished.length - MAX_FINISHED_PROCESSES_PER_TASK)) {
                taskMap.delete(stale.id);
            }
        }
        return { id, command: managed.command, cwd: managed.cwd, pid: managed.pid };
    }
    readOutput(taskId, processId, fromOffset) {
        const proc = this.tasks.get(taskId)?.get(processId);
        if (!proc) {
            throw new Error(`Background process '${processId}' not found for this task.`);
        }
        const totalAbsolute = proc.truncatedBytes + proc.output.length;
        const requested = typeof fromOffset === "number" && Number.isFinite(fromOffset) && fromOffset >= 0
            ? Math.floor(fromOffset)
            : 0;
        const relativeStart = Math.max(0, requested - proc.truncatedBytes);
        const slice = proc.output.slice(relativeStart);
        return {
            id: proc.id,
            command: proc.command,
            cwd: proc.cwd,
            status: proc.status,
            exitCode: proc.exitCode,
            startedAt: proc.startedAt,
            output: slice,
            nextOffset: totalAbsolute,
            totalChars: proc.output.length,
            truncatedPrefixChars: proc.truncatedBytes,
        };
    }
    listForTask(taskId) {
        const map = this.tasks.get(taskId);
        if (!map)
            return [];
        return Array.from(map.values()).map((p) => ({
            id: p.id,
            command: p.command,
            status: p.status,
            exitCode: p.exitCode,
        }));
    }
    stop(taskId, processId) {
        const proc = this.tasks.get(taskId)?.get(processId);
        if (!proc) {
            throw new Error(`Background process '${processId}' not found for this task.`);
        }
        if (proc.status === "running") {
            proc.status = "stopped";
            killProcessTree(proc, "SIGTERM");
            const timer = setTimeout(() => {
                if (proc.exitCode === null) {
                    killProcessTree(proc, "SIGKILL");
                }
            }, 500);
            if (typeof timer.unref === "function") {
                timer.unref();
            }
        }
        return { id: proc.id, status: proc.status };
    }
    hasProcessesForTask(taskId) {
        return (this.tasks.get(taskId)?.size ?? 0) > 0;
    }
    stopAllForTask(taskId) {
        const map = this.tasks.get(taskId);
        if (!map)
            return;
        for (const proc of map.values()) {
            if (proc.status === "running") {
                proc.status = "stopped";
                killProcessTree(proc, "SIGTERM");
                const timer = setTimeout(() => {
                    if (proc.exitCode === null) {
                        killProcessTree(proc, "SIGKILL");
                    }
                }, 400);
                if (typeof timer.unref === "function") {
                    timer.unref();
                }
            }
        }
        this.tasks.delete(taskId);
    }
}
//# sourceMappingURL=BackgroundCommandManager.js.map