import { execFile } from "node:child_process"
import { join } from "node:path"

export interface ProcessTreeEntry {
	pid: number
	parentPid: number
}

/** Validate the process identity snapshot; never retain executable paths or command lines. */
export function parseProcessSnapshot(
	output: string,
	platform: NodeJS.Platform,
	rootPid?: number,
	shellStart?: number,
): ProcessTreeEntry[] {
	let candidates: unknown[]
	if (platform === "win32") {
		const value: unknown = JSON.parse(output.trim().replace(/^\uFEFF/, "") || "[]")
		candidates = Array.isArray(value) ? value : [value]
	} else {
		candidates = output
			.trim()
			.split(/\r?\n/)
			.map((line) => {
				const [parent, child] = line.trim().split(/\s+/)
				return { ProcessId: Number(child), ParentProcessId: Number(parent) }
			})
	}
	const starts = new Map<number, number>()
	const entries = candidates.flatMap((value): ProcessTreeEntry[] => {
		if (typeof value !== "object" || value === null) return []
		const pid = "ProcessId" in value ? value.ProcessId : undefined
		const parentPid = "ParentProcessId" in value ? value.ParentProcessId : undefined
		const valid =
			typeof pid === "number" &&
			Number.isSafeInteger(pid) &&
			pid > 0 &&
			typeof parentPid === "number" &&
			Number.isSafeInteger(parentPid) &&
			parentPid >= 0
		if (!valid) return []
		if ("Started" in value && typeof value.Started === "number" && Number.isSafeInteger(value.Started))
			starts.set(pid, value.Started)
		return [{ pid, parentPid }]
	})
	// Windows retains a creator PID even after that PID is reused. Validate
	// the ancestry transitively: each child must start at or after its
	// parent's CreationDate, and the root link uses the root's own
	// CreationDate from the same snapshot rather than shellStart. Both use
	// the wall clock, so a backward clock step between shellStart and a
	// descendant's creation cannot make a genuine descendant look older
	// than its parent. A stale creator from a previous incarnation of a
	// reused PID starts before its parent, so it (and its subtree) is
	// dropped.
	if (platform !== "win32" || shellStart === undefined || rootPid === undefined) return entries
	const rootStarted = starts.get(rootPid) ?? shellStart
	const byParent = new Map<number, ProcessTreeEntry[]>()
	for (const entry of entries) {
		const siblings = byParent.get(entry.parentPid) ?? []
		siblings.push(entry)
		byParent.set(entry.parentPid, siblings)
	}
	const accepted = new Set<number>([rootPid])
	const result: ProcessTreeEntry[] = []
	const queue = [rootPid]
	for (let index = 0; index < queue.length; index++) {
		for (const child of byParent.get(queue[index]) ?? []) {
			if (accepted.has(child.pid)) continue
			const started = starts.get(child.pid)
			const parentStarted = queue[index] === rootPid ? rootStarted : starts.get(queue[index])
			if (started === undefined || parentStarted === undefined || started < parentStarted) continue
			accepted.add(child.pid)
			result.push(child)
			queue.push(child.pid)
		}
	}
	return result
}

/** A snapshot is not necessarily sorted by ancestry; also tolerate cycles and duplicate rows. */
export function descendantsOf(rootPid: number, snapshot: ProcessTreeEntry[]): ProcessTreeEntry[] {
	const children = new Map<number, ProcessTreeEntry[]>()
	for (const entry of snapshot) {
		const siblings = children.get(entry.parentPid) ?? []
		siblings.push(entry)
		children.set(entry.parentPid, siblings)
	}
	const seen = new Set([rootPid])
	const result: ProcessTreeEntry[] = []
	const queue = [rootPid]
	for (let index = 0; index < queue.length; index++) {
		for (const child of children.get(queue[index]) ?? []) {
			if (seen.has(child.pid)) continue
			seen.add(child.pid)
			result.push(child)
			queue.push(child.pid)
		}
	}
	return result
}

/** Two attempts share the five-second cancellation budget. WMIC is absent on affected Windows systems. Handle spawn errors and bound every lookup. */
export async function getChildProcesses(
	rootPid: number,
	platform: NodeJS.Platform = process.platform,
	shellStart?: number,
) {
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0) throw new Error("Invalid process ID")
	const windows = platform === "win32"
	const executable = windows
		? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
		: "ps"
	const args = windows
		? [
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,@{Name='Started';Expression={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress",
			]
		: ["-A", "-o", "ppid=,pid="]
	const output = await new Promise<string>((resolve, reject) => {
		execFile(
			executable,
			args,
			{ encoding: "utf8", windowsHide: true, timeout: 2_500, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 },
			(error, stdout) => {
				if (error) reject(error)
				else resolve(stdout)
			},
		)
	})
	const snapshot = parseProcessSnapshot(output, platform, rootPid, shellStart)
	// Unix reparents orphaned children. Trust the tree only if the shell was
	// still a direct child of this host in the same snapshot as its descendants.
	if (platform !== "win32" && !snapshot.some((row) => row.pid === rootPid && row.parentPid === process.pid)) return []
	return descendantsOf(rootPid, snapshot)
}
