import * as fs from "node:fs/promises"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import { withFileLock } from "../../utils/fileLock"

import { getErrorCode } from "../../utils/errorCode"

const pending = new Map<string, Set<Promise<string>>>()
const shortName = /^output-([1-9]\d*)\.txt$/
const legacyName = /^cmd-\d+\.txt$/
const fallbackName = /^cmd-\d+\.[1-9]\d*\.fallback$/
const completeName = /^cmd-\d+\.([1-9]\d*)\.ready$/

// Only names left by a failed publish need this hint while their owner is alive.
// No output data or Task references are held. Another host recovers them by PID.
const releasedCaptures = new Set<string>()
export function releaseClosedCapture(file: string): boolean {
	if (Number(completeName.exec(path.basename(file))?.[1]) !== process.pid) return false
	releasedCaptures.add(path.resolve(file))
	return true
}
export function artifactFileName(id: string): string | undefined {
	if (legacyName.test(id) || fallbackName.test(id) || completeName.test(id) || shortName.test(id)) return id
	if (/^output-[1-9]\d*$/.test(id)) return `${id}.txt`
	return undefined
}

/** Reserve a short, task-local name atomically, without replacing another output. */
export function registerCommandOutput(
	outputDir: string,
	source: { file: string; move?: boolean } | { content: string },
): Promise<string> {
	const directory = path.resolve(outputDir)
	const operations = pending.get(directory) ?? new Set<Promise<string>>()
	const previous = Array.from(operations).at(-1)
	const operation = (async () => {
		// File-backed output is staged under an existing task. A late callback must not recreate it.
		if ("content" in source) await fs.mkdir(directory, { recursive: true })
		const temporary = path.join(directory, `.output-${randomUUID()}.tmp`)
		try {
			if ("content" in source) {
				await fs.writeFile(temporary, source.content, { flag: "wx" })
			} else if (!source.move) {
				try {
					await fs.link(source.file, temporary)
				} catch (error) {
					if (!["ENOTSUP", "EPERM", "EXDEV"].includes(getErrorCode(error) ?? "")) throw error
					await fs.copyFile(source.file, temporary)
				}
			}
			// The final name becomes visible only after the entire write succeeds.
			await previous?.catch(() => {})
			// Lock acquisition retries missing directories. A deleted capture cannot recover
			// by waiting for a lock, and its task directory must stay deleted.
			if ("file" in source && source.move) await fs.access(source.file)
			return await withFileLock(path.join(directory, ".output-registration"), async () => {
				const files = await fs.readdir(directory)
				const next = files.reduce((max, file) => Math.max(max, Number(shortName.exec(file)?.[1] ?? 0)), 0) + 1
				if (!Number.isSafeInteger(next)) throw new Error("Command output reference range exhausted")
				const id = `output-${next}`
				const staged = "file" in source && source.move ? source.file : temporary
				await fs.rename(staged, path.join(directory, `${id}.txt`))
				return id
			})
		} finally {
			await fs
				.rm(temporary, { force: true })
				.catch((error) => console.error("Failed to clean up staged command output:", error))
		}
	})()
	pending.set(directory, operations)
	operations.add(operation)
	const release = () => {
		operations.delete(operation)
		if (operations.size === 0) pending.delete(directory)
	}
	void operation.then(release, release)
	return operation
}

/** Disposal drains pending registrations; saved output belongs to the task directory, not the live Task. */
export async function flushArtifactRegistrations(outputDir: string): Promise<void> {
	const directory = path.resolve(outputDir)
	await sweepAbandonedCaptures(directory)
	while (pending.has(directory)) {
		const operations = pending.get(directory)
		if (!operations) break
		const results = await Promise.allSettled(operations)
		const failure = results.find((result) => result.status === "rejected")
		if (failure?.status === "rejected") throw failure.reason
	}
}

// A task can outlive the host writing a capture. Never reap a live host's background output.
function ownerExited(pid: number) {
	if (pid === process.pid) return false
	try {
		process.kill(pid, 0)
		return false
	} catch (error) {
		return getErrorCode(error) === "ESRCH"
	}
}
async function removeAbandonedCapture(directory: string, file: string) {
	const owner = /^cmd-\d+\.([1-9]\d*)\.partial$/.exec(file)
	if (!owner || !ownerExited(Number(owner[1]))) return
	await fs.unlink(path.join(directory, file)).catch((error: unknown) => {
		if (getErrorCode(error) !== "ENOENT") console.warn("Could not remove abandoned output", error)
	})
}

async function sweepAbandonedCaptures(directory: string, files?: string[]) {
	try {
		for (const file of files ?? (await fs.readdir(directory)))
			if (file.endsWith(".partial")) await removeAbandonedCapture(directory, file)
	} catch (error) {
		if (getErrorCode(error) !== "ENOENT") console.warn("Could not check interrupted captures", error)
	}
}

export async function listCommandOutputs(outputDir: string): Promise<string[]> {
	try {
		const files = await fs.readdir(outputDir)
		await sweepAbandonedCaptures(outputDir, files)
		const names = new Set(files)
		for (const file of releasedCaptures) {
			if (path.dirname(file) === path.resolve(outputDir) && !names.has(path.basename(file)))
				releasedCaptures.delete(file)
		}
		const artifacts = await Promise.all(
			files
				.filter((file) => {
					// A live publisher may still rename a closed capture. Only advertise
					// recovery names once their owner can no longer publish a numbered ID.
					const owner = completeName.exec(file)
					return owner
						? !names.has(file.replace(/\.ready$/, ".fallback")) &&
								(releasedCaptures.has(path.resolve(outputDir, file)) || ownerExited(Number(owner[1])))
						: shortName.test(file) || legacyName.test(file) || fallbackName.test(file)
				})
				.map(async (file) => {
					try {
						const stats = await fs.stat(path.join(outputDir, file), { bigint: true })
						if (!stats.isFile()) return undefined
						return { file, modified: stats.mtimeNs, dev: stats.dev, ino: stats.ino }
					} catch (error) {
						if (getErrorCode(error) !== "ENOENT") throw error
						return undefined
					}
				}),
		)
		const visible = artifacts
			.filter((artifact) => artifact !== undefined)
			.sort((a, b) =>
				a.modified < b.modified
					? -1
					: a.modified > b.modified
						? 1
						: a.file.localeCompare(b.file, "en", { numeric: true }),
			)
		// One physical output must appear once. A legacy name that is a hard
		// link to a short, fallback, or recovery name is the same output.
		// Prefer the short reference when both names exist.
		const byIdentity = new Map<string, (typeof visible)[number]>()
		for (const artifact of visible) {
			const identity = `${artifact.dev}:${artifact.ino}`
			const existing = byIdentity.get(identity)
			if (!existing || (!shortName.test(existing.file) && shortName.test(artifact.file)))
				byIdentity.set(identity, artifact)
		}
		return [...byIdentity.values()]
			.sort((a, b) =>
				a.modified < b.modified
					? -1
					: a.modified > b.modified
						? 1
						: a.file.localeCompare(b.file, "en", { numeric: true }),
			)
			.map(({ file }) => (shortName.test(file) ? file.slice(0, -4) : file))
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return []
		throw error
	}
}
