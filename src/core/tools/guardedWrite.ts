/**
 * Guarded-write compare-and-swap core (upstream epic #1375, phase A4a).
 *
 * Wraps the S3 safeWriteText publish primitive behind version-token guards so
 * that every write is deterministic:
 *
 * - an unobserved target may only be created when it is absent
 *   (createIfAbsent);
 * - an observed target is published only when the on-disk version token still
 *   matches the token recorded at read time (replaceIfVersion);
 * - an edit-style write requires a prior observation (unobservedEditGuard).
 *
 * A per-absolute-path FIFO chain of tail promises orders concurrent
 * in-process writes to the same path: the first matching write wins, the rest
 * fail stale. Observations come from the task's S2 ObservationRegistry.
 */

import * as fs from "fs/promises"
import * as path from "path"

import { resolvePublishTarget, safeWriteText } from "../../services/file-safety/safeWriteText"
import { computeVersionToken } from "../../utils/versionToken"
import { acquireFileLock } from "../../utils/fileLock"
import type { Task } from "../task/Task"

// -- Types ------------------------------------------------------------------

/** Write kind that drives guard selection. */
export type GuardedWriteKind = "create" | "update" | "edit"

/** Internal error thrown when a guard rejects a write. */
class GuardRejectedError extends Error {
	constructor(
		message: string,
		readonly path: string,
	) {
		super(message)
		this.name = "GuardRejectedError"
	}
}

/**
 * A queued guarded write reached the head of its path's chain after the task that
 * issued it had already been aborted or disposed. Task.dispose() sets the same
 * `abort` flag that abortTask() sets, so that flag is the disposal signal visible
 * at this layer.
 */
export class CancelledTaskWriteError extends Error {
	readonly path: string
	constructor(absolutePath: string) {
		super(
			`Guarded write for ${absolutePath} was cancelled -- the task was aborted or disposed ` +
				"before its turn in the per-path write queue; nothing was published.",
		)
		this.name = "CancelledTaskWriteError"
		this.path = absolutePath
	}
}

// -- Per-path tail-promise chain --------------------------------------------

/**
 * Per-absolute-path FIFO chain of pending guarded writes (tail promise per
 * path). Every write enqueues onto the current tail for its path, so
 * concurrent writes to the same path run one at a time in submission order.
 *
 * The chain never leaks a rejection through itself: each link settles, a
 * rejected link is skipped by the next writer (a failed write must not block
 * later writes to the same path), and every caller receives its own link
 * promise to handle.
 *
 * Settled entries are evicted (below), so a long-lived extension does not
 * accumulate a map entry per distinct written path.
 */
const pendingChains = new Map<string, Promise<unknown>>()

/**
 * Enqueue a write operation on the per-path FIFO chain.
 *
 * Returns the promise for this link; it always settles. A prior link that
 * rejected is skipped, not propagated. The map entry for this link is
 * deleted once it settles — but only while it is still the current tail for
 * the path, so a replacement enqueued in the meantime keeps ownership.
 */
function enqueue<T>(pathKey: string, fn: () => Promise<T>): Promise<T> {
	const prev = pendingChains.get(pathKey) ?? Promise.resolve()
	const next = prev.then(fn, fn)
	pendingChains.set(pathKey, next)
	void next.then(
		() => {
			if (pendingChains.get(pathKey) === next) {
				pendingChains.delete(pathKey)
			}
		},
		() => {
			if (pendingChains.get(pathKey) === next) {
				pendingChains.delete(pathKey)
			}
		},
	)
	return next
}

// -- Guard primitives --------------------------------------------------------

/**
 * Extract a Node errno code (e.g. "ENOENT") from a thrown value, or
 * undefined when the value carries none.
 */
function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? (error as { code?: string }).code
		: undefined
}

/**
 * Run a guard check and its publish as one atomic step with respect to every writer
 * that honors the same advisory lock (safeWriteJson acquires it through fileLock).
 * Without the lock the version token can change between the check and the rename, so
 * a write that looked valid on the check can overwrite a newer file.
 */
async function withWriteLock<T>(absolutePath: string, run: () => Promise<T>): Promise<T> {
	// Lock the canonical publish target, not the caller's spelling of the path.
	// safeWriteJson resolves its publish target before locking, and acquireFileLock
	// runs with realpath:false, so an alias and its referent would otherwise take two
	// different lock files: a guarded write through the alias would not serialize with
	// a safeWriteJson publish through the referent and could overwrite it.
	const lockPath = await resolvePublishTarget(absolutePath)
	const release = await acquireFileLock(lockPath)
	try {
		return await run()
	} finally {
		await release()
	}
}

/** True when the path is absent on disk (fs.access reports ENOENT). */
async function fileIsAbsent(absolutePath: string): Promise<boolean> {
	try {
		await fs.access(absolutePath)
		return false
	} catch (error: unknown) {
		return errorCode(error) === "ENOENT"
	}
}

/**
 * The same question as fileIsAbsent, answered only from evidence about the target, for
 * the callers that turn the answer into a guard verdict. "A denial says nothing" is a
 * usable answer when the fallback is a publish that re-checks the file under the write
 * lock - that is the create path, which defers to the version guard. It is not usable
 * here: the completeness gate has no later check to defer to, so swallowing EACCES or
 * EIO would replace the error the guarded publish was about to propagate with a refusal
 * that sends the model to re-read a file the guard never managed to inspect. ENOENT is
 * the only denial that means absent; every other one is rethrown unchanged.
 */
async function fileIsAbsentStrict(absolutePath: string): Promise<boolean> {
	try {
		await fs.access(absolutePath)
		return false
	} catch (error: unknown) {
		if (errorCode(error) === "ENOENT") {
			return true
		}
		throw error
	}
}

/**
 * Publish content only if the target file does not exist.
 *
 * Rejects with a loud remediation error when the file already exists: the
 * write was issued for a file that was never read, so the caller must read
 * the file first, then retry.
 */
// authorizedRoot (when supplied) is re-verified under the write lock immediately
// before the commit rename: an ancestor swapped to an outside link after the
// caller-side check is caught before the rename follows it.
export async function createIfAbsent(absolutePath: string, content: string, authorizedRoot?: string): Promise<string> {
	return withWriteLock(absolutePath, async () => {
		try {
			await fs.access(absolutePath)
		} catch (error: unknown) {
			if (errorCode(error) !== "ENOENT") {
				// A real I/O failure (EACCES, EIO, ...) -- not a guard verdict.
				throw error
			}
			// Absent under the lock: no other lock-honoring writer can create it between
			// this check and the publish. A writer that does NOT honor the advisory lock can
			// still create the file while the staged copy is being written and fsynced, so
			// absence is re-asserted inside safeWriteText immediately before the commit
			// rename: the window then covers only that syscall, and a file that appears
			// before verification rejects the write instead of being silently clobbered;
			// one that appears after verification returns can still be overwritten.
			await safeWriteText(absolutePath, content, {
				preCommitVerify: async (targetPath) => {
					if (authorizedRoot !== undefined) {
						await assertWithinCanonicalRoot(authorizedRoot, targetPath)
					}
					try {
						await fs.access(targetPath)
					} catch (error: unknown) {
						if (errorCode(error) === "ENOENT") {
							return
						}
						throw error
					}
					throw new GuardRejectedError(
						"File appeared at " +
							targetPath +
							" while this write was being staged -- read the file first, then retry.",
						absolutePath,
					)
				},
			})
			// Recomputed under the same lock: the caller records this as the new
			// observation, so a later write is compared against what this publish
			// actually wrote rather than against no observation at all.
			return computeVersionToken(absolutePath)
		}

		throw new GuardRejectedError(
			"File already exists at " +
				absolutePath +
				" and was not read before this write -- read the file first, then retry.",
			absolutePath,
		)
	})
}

/**
 * Publish content only if the current on-disk version token equals
 * expectedVersion (the token observed at read time).
 *
 * On a match the content is published via the S3 safeWriteText primitive; on
 * a mismatch the write is rejected stale with a re-read-then-retry
 * remediation suffix.
 */
export async function replaceIfVersion(
	absolutePath: string,
	expectedVersion: string,
	content: string,
	authorizedRoot?: string,
): Promise<string> {
	return withWriteLock(absolutePath, async () => {
		let currentVersion: string
		try {
			currentVersion = await computeVersionToken(absolutePath)
		} catch (error: unknown) {
			if (errorCode(error) === "ENOENT") {
				// The observed file was deleted after the read: the version recorded
				// at read time no longer exists on disk. Normalize the raw ENOENT
				// into the guard's re-read-then-retry contract so the caller gets a
				// remediation it can act on, not a raw errno.
				throw new GuardRejectedError(
					"File was deleted after it was read -- the version recorded at read time (" +
						expectedVersion +
						") no longer exists; re-read the file, then retry.",
					absolutePath,
				)
			}
			// A real I/O failure (EACCES, EIO, ...) -- not a guard verdict.
			throw error
		}

		if (currentVersion === expectedVersion) {
			// The check and the publish run under the same lock, so the token cannot
			// change between them for any writer that honors it. A writer that does NOT
			// honor the advisory lock can still rewrite the file while the staged copy is
			// being written and fsynced, so the token is re-checked inside safeWriteText
			// immediately before the commit rename: the window then covers only that
			// syscall. A change the verification detects rejects the write; a change that
			// lands after verification returns and before the rename can still be
			// overwritten, so this narrows the race rather than closing it.
			await safeWriteText(absolutePath, content, {
				preCommitVerify: async (targetPath) => {
					if (authorizedRoot !== undefined) {
						await assertWithinCanonicalRoot(authorizedRoot, targetPath)
					}
					let verifiedVersion: string
					try {
						verifiedVersion = await computeVersionToken(targetPath)
					} catch (error: unknown) {
						if (errorCode(error) === "ENOENT") {
							throw new GuardRejectedError(
								"File was deleted after it was read -- the version recorded at read time (" +
									expectedVersion +
									") no longer exists; re-read the file, then retry.",
								absolutePath,
							)
						}
						throw error
					}
					if (verifiedVersion !== expectedVersion) {
						throw new GuardRejectedError(
							"Stale version at commit time -- the file changed while this write was being " +
								"staged (expected " +
								expectedVersion +
								", current " +
								verifiedVersion +
								"); re-read the file, then retry.",
							absolutePath,
						)
					}
				},
			})
			// The publish moved the token; hand the new one back so the caller can
			// record it instead of leaving the read-time token in the registry.
			return computeVersionToken(absolutePath)
		}

		throw new GuardRejectedError(
			"Stale version -- the file changed since you read it (expected " +
				expectedVersion +
				", current " +
				currentVersion +
				"); re-read the file, then retry.",
			absolutePath,
		)
	})
}

/**
 * Unobserved-edit guard: an edit-style write without a prior observation is
 * rejected before any I/O. The literal-match / patch logic stays with the
 * tools in S4b; this guard only verifies that a read happened first.
 *
 * Returns Promise<never> because the rejection is total: this function
 * never resolves.
 */
export async function unobservedEditGuard(absolutePath: string): Promise<never> {
	throw new GuardRejectedError("File not read yet -- read the file, then retry.", absolutePath)
}

// -- Public API --------------------------------------------------------------

/**
 * Resolve a relative or absolute path against task.cwd.
 *
 * path.resolve also normalizes an already-absolute input (collapsing "." / ".."
 * segments and trailing separators), so the key always matches the
 * ObservationRegistry key recorded at read time (ReadFileTool observes under
 * path.resolve(task.cwd, relPath)) and two spellings of one file share one
 * FIFO chain.
 */
function resolveAbsolutePath(task: Task, relPathOrAbsolute: string): string {
	return path.resolve(task.cwd, relPathOrAbsolute)
}

/**
 * Reject a write whose bytes would land outside the task working directory.
 * The lexical resolve above is not a boundary: a relative path can carry ".."
 * segments, and an intermediate symlink (link -> /external) makes an approved
 * workspace spelling publish outside the workspace while approval and
 * .rooignore judged the workspace spelling. Canonicalize through the nearest
 * existing ancestor - the shape the publish itself follows - and require the
 * result to sit under the canonical working directory. A workspace opened
 * through a symlink matches the lexical root too, so inside paths keep working.
 */
export async function assertWithinCanonicalRoot(cwd: string, absolutePath: string): Promise<void> {
	let root: string
	try {
		root = await fs.realpath(cwd)
	} catch (error: unknown) {
		// ENOENT falls back to the lexical root: the workspace directory may be
		// created by this very write. Any other inspection error propagates
		// rather than silently skipping the boundary.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error
		}
		root = path.resolve(cwd)
	}
	const lexicalRoot = path.resolve(cwd)
	const roots = lexicalRoot === root ? [root] : [root, lexicalRoot]
	// Resolve the nearest existing ancestor and re-append the missing tail, so
	// symlinked parents are judged by where the bytes actually land.
	let effective = absolutePath
	const tail: string[] = []
	let probe = absolutePath
	for (;;) {
		try {
			const real = await fs.realpath(probe)
			effective = tail.length > 0 ? path.join(real, ...tail) : real
			break
		} catch (error: unknown) {
			const code = (error as NodeJS.ErrnoException).code
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				throw error
			}
			const parent = path.dirname(probe)
			if (parent === probe) {
				effective = absolutePath
				break
			}
			tail.unshift(path.basename(probe))
			probe = parent
		}
	}
	const inside = roots.some((candidate) => effective === candidate || effective.startsWith(candidate + path.sep))
	if (!inside) {
		throw new Error(
			`guardedWrite: refusing to write ${absolutePath}: the target resolves to ${effective}, outside the working directory ${lexicalRoot}`,
		)
	}
}

/**
 * Guarded write entry point.
 *
 * 1. Resolves the absolute path against task.cwd and snapshots the observation from the
 *    task's S2 registry BEFORE the containment check's await, so a peer publish cannot
 *    move the version token or the completeness flag out from under an issued write.
 * 2. Picks the guard from that snapshot:
 *    - unobserved + edit: unobservedEditGuard;
 *    - unobserved + create/update: createIfAbsent (rejects if it exists);
 *    - observed + edit: replaceIfVersion on the read-time token. A targeted edit
 *      publishes lines computed against the current file rather than replacing a
 *      view the model is holding, so the read's completeness does not gate it;
 *    - observed + create on a file that vanished after the read: recreate;
 *    - observed otherwise: replaceIfVersion (CAS on the S1 version token), and a
 *      full-file replacement of a target that is still there needs an observation of
 *      the whole file: a read that covered only part of it is refused with a
 *      read-it-in-full remediation instead of publishing over the lines off-screen.
 * 3. Runs the chosen guard on the per-path FIFO chain so concurrent writes to
 *    the same path are deterministically ordered.
 * 4. Records the published token under the completeness the write was entitled to: a
 *    full-file replacement records a whole-file observation, a targeted edit keeps the
 *    completeness it was issued with, so an edit landing on a partial read cannot make a
 *    later whole-file replacement look authorised.
 */
export async function guardedWrite(
	task: Task,
	relPathOrAbsolute: string,
	content: string,
	kind: GuardedWriteKind = "update",
): Promise<void> {
	const absolutePath = resolveAbsolutePath(task, relPathOrAbsolute)
	// Snapshot the observation when the write is issued, not when its link runs, and
	// not across an await. The registry read is a map lookup with no I/O, so it costs
	// nothing to take it before the containment check; the await below is a filesystem
	// inspection that yields, and a peer write can publish and refresh the registry in
	// that window. An observation taken after it would carry the PEER's version token,
	// this write's compare-and-swap would match it, and content that was never issued
	// against the peer's file would replace it - the lost update the token exists to
	// prevent, arriving through the guard's own await instead of through the queue.
	// The completeness flag moves the same way: a peer read that covers the whole file
	// can replace a partial observation while this write is parked, and a write must not
	// inherit completeness it was not issued with. A refresh after a publish must not
	// retroactively validate a second write that was issued against the pre-publish
	// state: two concurrent writes to one path still have exactly one winner.
	const obs = task.observationRegistry.get(absolutePath)

	// The approval and .rooignore decisions were made on the workspace
	// spelling; verify the canonical target before any guarded I/O so a ".."
	// escape or a symlinked ancestor cannot publish outside the workspace.
	await assertWithinCanonicalRoot(task.cwd, absolutePath)

	return enqueue(absolutePath, async () => {
		// The link can reach the head of the queue long after the task that issued it is
		// gone (panel closed, task switched, abort landed while another write held the
		// path). Running it then would publish for a task that no longer serves requests
		// and re-observe the path, so the write stops here instead.
		if (task.abort) {
			throw new CancelledTaskWriteError(absolutePath)
		}

		let publishedVersion: string

		if (obs === undefined) {
			// Edit-style writes require a prior read: no observation, no write.
			if (kind === "edit") {
				await unobservedEditGuard(absolutePath)
			}
			// Never read: only an absent target may be created. (The edit guard
			// above rejects before reaching this line.)
			publishedVersion = await createIfAbsent(absolutePath, content, task.cwd)
		} else if (kind === "edit") {
			publishedVersion = await replaceIfVersion(absolutePath, obs.version, content, task.cwd)
		} else if (kind === "create" && (await fileIsAbsent(absolutePath))) {
			// kind is "create" or "update": a "create" on a file that vanished
			// after the read recreates it.
			publishedVersion = await createIfAbsent(absolutePath, content, task.cwd)
		} else {
			// Full-file replacement. The model is holding the whole file as its write's
			// content, so it needs the whole file as its authority: a read that stopped at a
			// slice, a line range or the line limit leaves the lines off-screen uncared for,
			// and publishing over them silently deletes content nobody observed.
			//
			// A target that has since vanished is not a replacement of anything observed, so
			// the version check below keeps answering for it -- hence the absence check, which
			// is paid for only on this partial-read path (a "create" reaching here was already
			// shown to exist by the branch above, so it short-circuits). The check is the
			// strict one: an inspection that fails for a reason other than absence is rethrown
			// rather than turned into a verdict about the read, because this gate has no later
			// check to defer it to.
			if (!obs.complete && (kind === "create" || !(await fileIsAbsentStrict(absolutePath)))) {
				throw new GuardRejectedError(
					`File was read only in part -- ${absolutePath} was last read as a slice, a line range or a truncated view, and this write replaces the whole file; read the file in full, then retry.`,
					absolutePath,
				)
			}
			// Otherwise the version recorded at read time must still match the
			// on-disk token.
			publishedVersion = await replaceIfVersion(absolutePath, obs.version, content, task.cwd)
		}

		// The file on disk is now what this write published. Record that token: a
		// later guarded write must compare against it rather than the read-time (or,
		// for a created file, missing) token, which is what the result message
		// "you do not need to re-read the file" promises.
		//
		// Completeness travels with the write that published, and the two kinds differ. A
		// full-file replacement leaves the disk holding exactly the content this write carried,
		// so recording a whole-file observation there describes the file the write produced. A
		// targeted edit publishes lines computed against the current file rather than replacing
		// a view, so it carries no whole-file authority: refreshing to true here would hand the
		// next full-file replacement an observation of the whole file the model was never shown,
		// which is exactly what the gate above this line refuses. The snapshot the write was
		// issued against is therefore the value an edit publish carries forward - the same
		// reason a peer read must not lend completeness to a write parked in the queue.
		const publishedComplete = kind === "edit" ? (obs?.complete ?? false) : true
		task.observationRegistry.observe(absolutePath, publishedVersion, publishedComplete)
	})
}

/**
 * Reset the per-path tail-promise chains (test hook).
 *
 * @internal Test-only: production code never resets the chains, so the production
 * dead-code check must not report this export as unused.
 */
export function resetChain(): void {
	pendingChains.clear()
}
