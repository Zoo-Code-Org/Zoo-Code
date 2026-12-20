import * as crypto from "crypto"
import { spawn, type ChildProcessByStdio } from "child_process"
import type { Readable } from "stream"

export type BackgroundProcessStatus = "running" | "exited" | "stopped"

export interface BackgroundProcessFinishedSnapshot {
	id: string
	command: string
	cwd: string
	status: BackgroundProcessStatus
	exitCode: number | null
	finishedAt?: number
}

interface ManagedBackgroundProcess {
	id: string
	taskId: string
	command: string
	cwd: string
	pid?: number
	status: BackgroundProcessStatus
	exitCode: number | null
	startedAt: number
	finishedAt?: number
	onFinish?: (snapshot: BackgroundProcessFinishedSnapshot) => void
	finishNotified?: boolean
	output: string
	truncatedBytes: number
	child: ChildProcessByStdio<null, Readable, Readable>
}

export interface BackgroundProcessSnapshot {
	id: string
	command: string
	cwd: string
	status: BackgroundProcessStatus
	exitCode: number | null
	startedAt: number
	finishedAt?: number
	output: string
	nextOffset: number
	totalChars: number
	truncatedPrefixChars: number
}

const MAX_ACTIVE_PROCESSES_PER_TASK = 5
const MAX_FINISHED_PROCESSES_PER_TASK = 15
const MAX_OUTPUT_CHARS = 64 * 1024

function getShellSpec(command: string): { file: string; args: string[] } {
	if (process.platform === "win32") {
		return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] }
	}
	return { file: process.env.SHELL || "/bin/bash", args: ["-c", command] }
}

function killProcessTree(proc: ManagedBackgroundProcess, signal: NodeJS.Signals): void {
	try {
		if (process.platform !== "win32" && typeof proc.pid === "number" && proc.pid > 0) {
			process.kill(-proc.pid, signal)
			return
		}
	} catch {
		// Fall back to direct child.kill when process group kill isn't applicable.
	}
	try {
		proc.child.kill(signal)
	} catch {
		// ignore
	}
}

export class BackgroundCommandManager {
	private static instance: BackgroundCommandManager | undefined
	private readonly tasks = new Map<string, Map<string, ManagedBackgroundProcess>>()

	static getInstance(): BackgroundCommandManager {
		if (!this.instance) {
			this.instance = new BackgroundCommandManager()
		}
		return this.instance
	}

	private getTaskMap(taskId: string): Map<string, ManagedBackgroundProcess> {
		let map = this.tasks.get(taskId)
		if (!map) {
			map = new Map()
			this.tasks.set(taskId, map)
		}
		return map
	}

	private notifyFinish(proc: ManagedBackgroundProcess): void {
		if (proc.finishNotified || !proc.onFinish) {
			return
		}
		proc.finishNotified = true
		try {
			proc.onFinish({
				id: proc.id,
				command: proc.command,
				cwd: proc.cwd,
				status: proc.status,
				exitCode: proc.exitCode,
				finishedAt: proc.finishedAt,
			})
		} catch {
			// A consumer callback must never break process bookkeeping.
		}
	}

	private finishProcess(proc: ManagedBackgroundProcess, status: BackgroundProcessStatus, exitCode: number | null): void {
		if (proc.finishedAt !== undefined) {
			return
		}
		proc.status = status
		proc.exitCode = exitCode
		proc.finishedAt = Date.now()
		this.notifyFinish(proc)
	}

	private appendOutput(proc: ManagedBackgroundProcess, chunk: string): void {
		if (!chunk) return
		proc.output += chunk
		if (proc.output.length > MAX_OUTPUT_CHARS) {
			const excess = proc.output.length - MAX_OUTPUT_CHARS
			proc.output = proc.output.slice(excess)
			proc.truncatedBytes += excess
		}
	}

	start(options: {
		taskId: string
		command: string
		displayCommand?: string
		cwd: string
		onFinish?: (snapshot: BackgroundProcessFinishedSnapshot) => void
	}): {
		id: string
		command: string
		cwd: string
		pid?: number
	} {
		const taskMap = this.getTaskMap(options.taskId)
		const runningCount = Array.from(taskMap.values()).filter((p) => p.status === "running").length
		if (runningCount >= MAX_ACTIVE_PROCESSES_PER_TASK) {
			throw new Error(
				`Maximum active background commands (${MAX_ACTIVE_PROCESSES_PER_TASK}) reached for this task. Stop an existing process first.`,
			)
		}

		const id = `bg-${crypto.randomUUID().slice(0, 8)}`
		const { file, args } = getShellSpec(options.command)
		const child = spawn(file, args, {
			cwd: options.cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		})

		const managed: ManagedBackgroundProcess = {
			id,
			taskId: options.taskId,
			command: options.displayCommand ?? options.command,
			cwd: options.cwd,
			pid: child.pid,
			status: "running",
			exitCode: null,
			startedAt: Date.now(),
			onFinish: options.onFinish,
			output: "",
			truncatedBytes: 0,
			child,
		}

		child.stdout.on("data", (buf: Buffer) => {
			this.appendOutput(managed, buf.toString("utf8"))
		})
		child.stderr.on("data", (buf: Buffer) => {
			this.appendOutput(managed, buf.toString("utf8"))
		})
		child.on("close", (code) => {
			this.finishProcess(managed, managed.status === "running" ? "exited" : managed.status, code)
			if (managed.finishedAt !== undefined) {
				managed.exitCode = code
			}
		})
		child.on("error", (err) => {
			this.appendOutput(managed, `\n[process error] ${err.message}\n`)
			this.finishProcess(managed, managed.status === "running" ? "exited" : managed.status, managed.exitCode)
		})

		taskMap.set(id, managed)
		const finished = Array.from(taskMap.values()).filter((p) => p.status !== "running")
		if (finished.length > MAX_FINISHED_PROCESSES_PER_TASK) {
			finished.sort((a, b) => a.startedAt - b.startedAt)
			for (const stale of finished.slice(0, finished.length - MAX_FINISHED_PROCESSES_PER_TASK)) {
				taskMap.delete(stale.id)
			}
		}
		return { id, command: managed.command, cwd: managed.cwd, pid: managed.pid }
	}

	readOutput(taskId: string, processId: string, fromOffset?: number | null): BackgroundProcessSnapshot {
		const proc = this.tasks.get(taskId)?.get(processId)
		if (!proc) {
			throw new Error(`Background process '${processId}' not found for this task.`)
		}
		const totalAbsolute = proc.truncatedBytes + proc.output.length
		const requested =
			typeof fromOffset === "number" && Number.isFinite(fromOffset) && fromOffset >= 0
				? Math.floor(fromOffset)
				: 0
		const relativeStart = Math.max(0, requested - proc.truncatedBytes)
		const slice = proc.output.slice(relativeStart)
		return {
			id: proc.id,
			command: proc.command,
			cwd: proc.cwd,
			status: proc.status,
			exitCode: proc.exitCode,
			startedAt: proc.startedAt,
			finishedAt: proc.finishedAt,
			output: slice,
			nextOffset: totalAbsolute,
			totalChars: proc.output.length,
			truncatedPrefixChars: proc.truncatedBytes,
		}
	}

	listForTask(
		taskId: string,
	): Array<{ id: string; command: string; status: BackgroundProcessStatus; exitCode: number | null }> {
		const map = this.tasks.get(taskId)
		if (!map) return []
		return Array.from(map.values()).map((p) => ({
			id: p.id,
			command: p.command,
			status: p.status,
			exitCode: p.exitCode,
		}))
	}

	stop(taskId: string, processId: string): { id: string; status: BackgroundProcessStatus } {
		const proc = this.tasks.get(taskId)?.get(processId)
		if (!proc) {
			throw new Error(`Background process '${processId}' not found for this task.`)
		}
		if (proc.status === "running") {
			proc.status = "stopped"
			proc.finishedAt = Date.now()
			this.notifyFinish(proc)
			killProcessTree(proc, "SIGTERM")
			const timer = setTimeout(() => {
				if (proc.exitCode === null) {
					killProcessTree(proc, "SIGKILL")
				}
			}, 500)
			if (typeof timer.unref === "function") {
				timer.unref()
			}
		}
		return { id: proc.id, status: proc.status }
	}

	hasProcessesForTask(taskId: string): boolean {
		return (this.tasks.get(taskId)?.size ?? 0) > 0
	}

	stopAllForTask(taskId: string): void {
		const map = this.tasks.get(taskId)
		if (!map) return
		for (const proc of map.values()) {
			if (proc.status === "running") {
				proc.status = "stopped"
				proc.finishedAt = Date.now()
				this.notifyFinish(proc)
				killProcessTree(proc, "SIGTERM")
				const timer = setTimeout(() => {
					if (proc.exitCode === null) {
						killProcessTree(proc, "SIGKILL")
					}
				}, 400)
				if (typeof timer.unref === "function") {
					timer.unref()
				}
			}
		}
		this.tasks.delete(taskId)
	}
}
