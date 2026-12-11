import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import { JsonStreamStringify } from "json-stream-stringify"

import { resolveLockKey, resolvePublishTarget } from "../services/file-safety/safeWriteText"

import { getErrorCode } from "./errorCode"
import { acquireFileLock } from "./fileLock"
import { recoverInterruptedReplacement } from "./jsonFileRecovery"

/**
 * Stages reported through the optional `trace` callback. They mark the
 * replacement-protocol steps that matter when diagnosing interrupted or
 * failing writes: the recovery pass, the temp-file write, the backup rename
 * of the EPERM fallback, the commit rename, and completion.
 */
export type SafeWriteJsonTraceStage =
	"recover" | "write-start" | "backup-rename" | "replacement-rename" | "write-complete"

export type SafeWriteJsonTrace = (event: { stage: SafeWriteJsonTraceStage; detail?: string }) => void

/**
 * Options for safeWriteJson function
 */
export interface SafeWriteJsonOptions {
	/**
	 * Whether to pretty-print the JSON output with indentation.
	 * When true, uses tab characters for indentation.
	 * When false or undefined, outputs compact JSON.
	 * @default false
	 */
	prettyPrint?: boolean

	/**
	 * When provided, the current file is read under the advisory lock
	 * and passed to this function along with the incoming data. The
	 * return value replaces `data` for the write. This turns a blind
	 * overwrite into an atomic read-modify-write, preventing cross-process
	 * lost updates. `existing` is null when the file does not exist or
	 * cannot be parsed.
	 */
	merge?: (existing: unknown, incoming: unknown) => unknown

	/**
	 * When provided, receives one event per replacement-protocol step (see
	 * SafeWriteJsonTraceStage). Callers such as the task-message save use it
	 * to emit diagnostic trace lines; it never influences the write itself.
	 */
	trace?: SafeWriteJsonTrace
	/**
	 * Restrict the write to a directory. The publish target is resolved through
	 * symlinks before this check runs, so a caller that picked the path from a
	 * known scope (a workspace, a project settings directory) can refuse a write
	 * that a planted symlink would land somewhere else. The check runs before the
	 * advisory lock is taken and before anything is staged, and it is repeated on
	 * the resolved publish target inside the lock so a peer writer that moved the
	 * referent in between is caught too. Confinement is active whenever this option
	 * is DEFINED: a declared root that is empty or whitespace-only is rejected
	 * rather than silently disabling the checks.
	 *
	 * What it does NOT cover: an ancestor DIRECTORY of the target that is replaced
	 * by a link in the window between the last check and the commit rename. Both
	 * checks decide from the final component as it resolves at their own instant,
	 * and publication is path based - the parent-directory creation and the commit
	 * rename both take a path - so an ancestor swapped after the check redirects the
	 * publish. Two outcomes are possible, and both are REPORTED: if the swapped-in
	 * path already has a file at the target name, the commit rename replaces it and
	 * the post-commit re-check undoes the publication - the escape comes back as
	 * ConfinedPathEscapeError, and the file that was already sitting outside is not
	 * restored; if it does not, the write follows the swapped ancestor, lands
	 * OUTSIDE the declared scope, and the same re-check removes the bytes this write
	 * published there. A confinement root that is itself replaced during the window
	 * is caught by the root-identity re-check after the commit, though a physically
	 * moved tree leaves the bytes where they are. This option claims that every
	 * escape is detected and that its own bytes do not stay outside; it claims no
	 * outcome that preserves a file outside the scope, and it confines the target it
	 * resolved, not the directory tree above it. Making the claim cover that window
	 * needs a publish
	 * that walks from an already-open directory handle with no-follow semantics
	 * (openat/renameat over a directory fd); this runtime exposes neither, so the
	 * claim is narrowed here instead of being made true. A caller that needs
	 * containment across that window cannot get it from this option.
	 */
	confineTo?: string
}

/**
 * Thrown when a write declared with `confineTo` resolves outside that directory.
 */
export class ConfinedPathEscapeError extends Error {
	constructor(
		readonly requestedPath: string,
		readonly resolvedPath: string,
		readonly confineTo: string,
	) {
		super(
			`Refusing to write ${resolvedPath}: it resolves outside the confined directory ${confineTo} (requested ${requestedPath}).`,
		)
		this.name = "ConfinedPathEscapeError"
	}
}

function createTempFilePath(absoluteFilePath: string, kind: "new" | "bak"): string {
	return path.join(
		path.dirname(absoluteFilePath),
		`.${path.basename(absoluteFilePath)}.${kind}_${Date.now()}_${Math.random().toString(36).substring(2)}.tmp`,
	)
}

/**
 * Canonicalize the directory a write is confined to. The publish target is fully
 * resolved through symlinks, so the scope has to be resolved the same way or a
 * scope path that itself runs through a symlink (macOS /var -> /private/var is the
 * common case) would compare lexically against a resolved target and reject every
 * legitimate in-scope write. When the scope does not exist yet, the nearest
 * existing ancestor is resolved and the remainder re-appended. The existing ancestor
 * is returned alongside the re-joined root because the re-joined remainder has no
 * on-disk identity yet - the write creates it below the confinement check - so a
 * caller that needs an identity must take it from the prefix that does exist.
 */
type ResolvedScopeRoot = { root: string; existingAncestor: string }

async function _resolveScopeRoot(confineTo: string): Promise<ResolvedScopeRoot> {
	const lexical = path.resolve(confineTo)
	try {
		const real = await fs.realpath(lexical)
		return { root: real, existingAncestor: real }
	} catch (error: unknown) {
		// Only a missing path means "walk up and re-join". EACCES or ELOOP means the
		// scope cannot be canonicalized at all, and continuing would build a partly
		// lexical root that can disagree with the canonical target - the failure has to
		// surface rather than decide the scope from a guess.
		if (getErrorCode(error) !== "ENOENT") {
			throw error
		}
		const missing: string[] = []
		let ancestor = lexical
		while (true) {
			const parent = path.dirname(ancestor)
			if (parent === ancestor) {
				return { root: lexical, existingAncestor: lexical }
			}
			missing.push(path.basename(ancestor))
			ancestor = parent
			try {
				const real = await fs.realpath(ancestor)
				return { root: path.join(real, ...missing.reverse()), existingAncestor: real }
			} catch (innerError: unknown) {
				if (getErrorCode(innerError) !== "ENOENT") {
					throw innerError
				}
			}
		}
	}
}

/**
 * Reject a candidate publish path that escapes the caller's confined scope.
 * Shared by the pre-lock check and the in-lock check so both canonicalize the
 * same way: the candidate is resolved through symlinks and compared against the
 * resolved scope root.
 */
function _assertWithinScope(requestedPath: string, candidatePath: string, scopeRoot: string): void {
	const relative = path.relative(scopeRoot, candidatePath)
	if (relative === "" || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
		throw new ConfinedPathEscapeError(requestedPath, candidatePath, scopeRoot)
	}
}

/**
 * The scope root a caller declared, or undefined when no scope was declared.
 * Confinement is active whenever confineTo is DEFINED: a declared root that is
 * empty or whitespace-only cannot contain any canonicalized path - path.resolve("")
 * is the process cwd, not the scope the caller named - so it fails closed here
 * instead of silently disabling the checks below, which would let the write
 * follow any symlink with no scope check at all. Both confinement checks key off
 * this single decision, so they can never disagree about whether a scope is
 * active.
 */
function _declaredScopeRoot(confineTo: string | undefined, requestedPath: string): string | undefined {
	if (confineTo === undefined) {
		return undefined
	}
	if (confineTo.trim() === "") {
		throw new ConfinedPathEscapeError(requestedPath, requestedPath, confineTo)
	}
	return confineTo
}

/**
 * Undo exactly the file this write published at the escaped location.
 *
 * The path alone cannot prove the file is ours: a concurrent writer can replace it
 * between the commit and this re-check, and unlinking on the name would then delete a
 * peer's file. The bytes this write staged are therefore compared with the bytes now on
 * disk, and a mismatch leaves the peer's file untouched. Where the publish recorded the
 * identity it landed with, that identity is what must still be there: a byte record cannot
 * tell this write's file from a peer's that happens to hold the same JSON, and a peer that
 * rewrote the file in place keeps both the name and the length.
 *
 * Reports whether it removed this write's file, so the caller can tell a name it may put
 * something back on from a name it may not. The undo owns a removal only when it
 * performed one: an unlink that was refused leaves this write's file at the name, and a
 * name a peer took away between the last look and the unlink was removed by that peer.
 * Neither is answered yes. Where nothing was taken back the displaced content is still
 * offered to the name, so a failed undo cannot turn into a silent loss of it.
 * @internal Exported for the escape-undo regression tests.
 */
export async function undoEscapedPublish(
	publishedPath: string,
	expectedBytes: Buffer | undefined,
	recordedIdentity?: PublishedIdentity,
	displacedBytes?: Buffer,
	displacedMode?: number,
): Promise<boolean> {
	if (expectedBytes === undefined) {
		return false
	}
	const before = await fs.stat(publishedPath, { bigint: true }).catch(() => undefined)
	if (!before) {
		return false
	}
	// When the publish left an identity record, the file at the escaped name has to be that
	// file: same inode, same length, same timestamps. A peer that replaced the publish with
	// its own file - even one holding the very same bytes - moves at least the inode, and a
	// peer that rewrote it in place moves both timestamps. Either way this write's undo may
	// not remove it, and the escape is still reported to the caller.
	if (
		recordedIdentity !== undefined &&
		(before.dev !== recordedIdentity.dev ||
			before.ino !== recordedIdentity.ino ||
			before.size !== recordedIdentity.size ||
			before.mtimeMs !== recordedIdentity.mtimeMs ||
			before.ctimeMs !== recordedIdentity.ctimeMs)
	) {
		return false
	}
	const actualBytes = await fs.readFile(publishedPath).catch(() => undefined)
	if (actualBytes === undefined || !actualBytes.equals(expectedBytes)) {
		return false
	}
	// Re-stat immediately before the unlink: a peer may have replaced the file between the
	// read and the delete, and unlinking it would remove that peer's content. Device, inode
	// and length do not prove the bytes are still the ones the read above verified: a peer
	// that writes through the same name keeps the inode, and a payload of the same length
	// keeps the size. The two timestamps are what say whether anything wrote through the
	// name since that read, so this guard compares what the record above already compares.
	// The limit of this guard is the granularity of the two timestamps it compares: a
	// filesystem stamps file times from a clock that advances in ticks, so a peer that
	// rewrote through this name with a payload of the same length, within one tick, leaves
	// device, inode, length, mtime and ctime exactly as the record above holds them.
	// Measured on one Windows host over 400 same-length in-place rewrites sampled about
	// 452 us apart, 316 of them reported an unchanged mtimeNs and ctimeNs. Nothing here
	// can tell that peer's file from an untouched one, so this guard proceeds and the
	// undo removes content the peer published. Comparing the bytes a second time would
	// catch that, at the cost of another read of the published file on every undo.
	const after = await fs.stat(publishedPath, { bigint: true }).catch(() => undefined)
	if (
		!after ||
		after.dev !== before.dev ||
		after.ino !== before.ino ||
		after.size !== before.size ||
		after.mtimeMs !== before.mtimeMs ||
		after.ctimeMs !== before.ctimeMs
	) {
		return false
	}
	// Removing this write's file is the whole of what this undo may claim. A refused unlink
	// leaves the file at the name holding this write's bytes, and a name a peer removed
	// between the last look and this call was removed by that peer. The caller reads a yes
	// as "the name is free to fill again", so answering yes to a name that still carries
	// this write's file is what let the displaced content go missing without a word.
	if (
		await fs.unlink(publishedPath).then(
			() => true,
			() => false,
		)
	) {
		return true
	}
	// Nothing was taken back. The name either still holds this write's file or is empty.
	// In the empty case the displaced content goes back onto it now; in the occupied case
	// the restore declines with EEXIST and names the failure. Skipping the attempt here
	// would make a refused undo a permanent, silent loss of somebody else's file.
	await _restoreDisplacedTarget(publishedPath, displacedBytes, displacedMode)
	return false
}

/**
 * Puts back the file a confined commit rename displaced, when there is one to put back.
 * Best effort like the other permission and cleanup steps here: the escape is reported to
 * the caller whether or not the displaced content could be written again, and a failure is
 * named rather than swallowed. It fills the name only while nobody else holds it, and
 * it puts back the access policy the displaced file had - see the two windows noted in
 * the body.
 */
async function _restoreDisplacedTarget(
	publishedPath: string,
	displacedBytes: Buffer | undefined,
	displacedMode?: number,
): Promise<void> {
	if (displacedBytes === undefined) {
		return
	}
	try {
		// Exclusive creation: a process that never took the advisory lock can file its own
		// content under this name in the moment the undo left it empty, and a default open
		// would replace that file with this write's displaced bytes. Refusing with EEXIST
		// leaves it to its owner, and the catch below names the failure.
		await fs.writeFile(publishedPath, displacedBytes, { flag: "wx" })
		if (displacedMode !== undefined) {
			// The mode goes on after the creation, because a creation honours the umask: a
			// 0o600 file the commit displaced would otherwise come back as 0o644 under a
			// 0o022 umask (measured on ext4 with node v22.23.4). The two steps are not one
			// atomic act. Between them the name already carries the displaced bytes at the
			// mode an ordinary creation gives - 0o644 under a 0o022 umask - so a reader that
			// opens in that window sees the content one permission class wider than the file
			// it displaced. Closing it would need the mode set at creation, which means
			// clearing the process-wide umask around this call, or a descriptor-level create
			// with the mode; this module's publish path above avoids both kinds of state.
			await fs.chmod(publishedPath, displacedMode)
		}
	} catch (restoreError: unknown) {
		console.error(`Could not restore the file the escaped publish displaced at ${publishedPath}:`, restoreError)
	}
}

/**
 * The identity a publish landed with: the inode, the length, and the timestamps that move
 * when somebody else writes through the same name.
 * @internal Exported for the escape-undo regression tests.
 */
export type PublishedIdentity = {
	dev: bigint
	ino: bigint
	size: bigint
	mtimeMs: bigint
	ctimeMs: bigint
}

/**
 * Records the identity a published name carries: the inode the commit rename brought
 * across, and the timestamps as this write last left them, including any mode this write
 * applied after the rename. A stat that will not answer costs the undo its strongest
 * record and falls back to the byte comparison it has always made, rather than failing a
 * publish that has already landed.
 */
async function _recordPublishedIdentity(publishedPath: string): Promise<PublishedIdentity | undefined> {
	try {
		const staged = await fs.stat(publishedPath, { bigint: true })
		return {
			dev: staged.dev,
			ino: staged.ino,
			size: staged.size,
			mtimeMs: staged.mtimeMs,
			ctimeMs: staged.ctimeMs,
		}
	} catch (statError: unknown) {
		console.error(`Could not record the identity of the published ${publishedPath}:`, statError)
		return undefined
	}
}

/**
 * Safely writes JSON data to a file.
 * - Creates parent directories if they don't exist
 * - Uses 'proper-lockfile' for inter-process advisory locking to prevent concurrent writes to the same path.
 * - Recovers an interrupted previous write before touching the file: restores an orphaned backup when the canonical path is absent, and removes leftover temp files.
 * - Writes to a temporary file first, then commits it with a single atomic rename, so the committed target stays readable through an interrupted write.
 * - When a single rename over the target fails with EPERM (a reader holds the file open on Windows), falls back to backing the target up before replacing it.
 * - With confineTo declared, refuses a publish whose resolved target lands outside that directory, before the lock and again under it.
 * - Attempts to roll back and clean up in case of errors.
 * - Supports pretty-printing with indentation while maintaining streaming efficiency.
 *
 * @param {string} filePath - The absolute path to the target file.
 * @param {unknown} data - The data to serialize to JSON and write.
 * @param {SafeWriteJsonOptions} options - Optional configuration for JSON formatting.
 * @returns {Promise<void>}
 */

async function safeWriteJson(filePath: string, data: unknown, options?: SafeWriteJsonOptions): Promise<void> {
	const absoluteFilePath = path.resolve(filePath)
	let releaseLock = async () => {} // Initialized to a no-op

	// For directory creation
	const dirPath = path.dirname(absoluteFilePath)

	// Ensure directory structure exists with improved reliability
	// Declared outside the protected block so the catch and finally can still name
	// the target when the resolution itself rejects.
	let resolvedTargetPath: string | undefined

	// Confinement is decided once, up front, so both checks below agree on whether a
	// scope is active: active whenever confineTo is defined, with a declared-but-empty
	// root failing closed before the lock key is resolved, before the lock is taken,
	// before any directory is created, and before anything is staged.
	const confinementRoot = _declaredScopeRoot(options?.confineTo, absoluteFilePath)

	// The scope root the pre-lock check will authorize, captured with its identity:
	// a directory renamed out from under a confined write and replaced at the same
	// spelling is a different directory, and only an identity comparison can tell
	// that the published bytes no longer sit in the directory the caller named.
	let authorizedScopeRoot: { root: string; identityOf: string; dev: bigint; ino: bigint } | undefined

	// Lock key: the symlink referent when the path is an existing symlink, so a
	// symlink alias and its referent share one lock. The key must be computable
	// while a peer writer is mid-commit (backup mode renames the referent away and
	// back), so the walk tolerates a dangling link instead of rejecting it here.
	let lockKey = await resolveLockKey(absoluteFilePath)

	// Confinement, if the caller declared a scope, is checked BEFORE the lock is
	// Also before the parent-directory creation below: an out-of-scope target with a
	// missing parent would otherwise get a directory created outside confineTo.
	// taken: proper-lockfile creates ${lockKey}.lock beside the lock key, and the key
	// is the symlink referent, so a repository-planted link out of the scope would
	// otherwise create a lock directory outside the scope (and an unwritable referent
	// directory would surface a lock-acquisition error after retries instead of
	// ConfinedPathEscapeError). Repeated on the resolved publish target inside the
	// lock, since a peer writer may move the referent in between.
	if (confinementRoot !== undefined) {
		const resolvedScope = await _resolveScopeRoot(confinementRoot)
		const scopeRoot = resolvedScope.root
		_assertWithinScope(absoluteFilePath, (await _resolveScopeRoot(lockKey)).root, scopeRoot)
		// The identity is taken from the deepest directory that actually exists, not from the
		// re-joined scope root: _resolveScopeRoot resolves the nearest existing ancestor on
		// purpose and the parent-directory creation below is what brings the remainder into
		// being, so a confined first-run write - a scope the caller declared but nobody has
		// created yet - had no name to stat here and threw a raw ENOENT instead of writing.
		// Containment of the remainder is still decided by name on the resolved publish
		// target, at the commit point and in the teardown check below.
		const identityOf = resolvedScope.existingAncestor
		const rootIdentity = await fs
			.stat(identityOf, { bigint: true })
			.catch((error: unknown) => (getErrorCode(error) === "ENOENT" ? undefined : Promise.reject(error)))
		authorizedScopeRoot =
			rootIdentity === undefined
				? undefined
				: { root: scopeRoot, identityOf, dev: rootIdentity.dev, ino: rootIdentity.ino }
	}

	// Ensure directory structure exists with improved reliability
	try {
		// Create directory with recursive option
		await fs.mkdir(dirPath, { recursive: true })

		// Verify directory exists after creation attempt
		await fs.access(dirPath)
	} catch (dirError: unknown) {
		console.error(`Failed to create or access directory for ${absoluteFilePath}:`, dirError)
		throw dirError
	}

	// Acquire the lock before any file operations. `acquireFileLock` owns the
	// shared advisory lock protocol, so callers that lock the same path with
	// it (for example task-history deletion) serialize with this write.
	// If lock acquisition fails, it throws immediately. The releaseLock
	// remains a no-op, so the finally block in the main file operations
	// try-catch-finally won't try to release an unacquired lock if this
	// path is taken.
	releaseLock = await acquireFileLock(lockKey)

	// Declared before the protected block so the catch can name the bytes an escaped
	// publish left behind; the assignment below stays where our copy put it.
	let stagedBytes: Buffer | undefined
	let displacedBytes: Buffer | undefined
	// The displaced file's mode travels with its bytes: the restore below creates the
	// name fresh, and a creation left to the process umask is not the mode the file
	// that stood there before this write had.
	let displacedMode: number | undefined

	// Set once the commit rename has landed; the rollback below may only restore the
	// backup while the committed replacement has not been published yet.
	let committedBeforeTeardown = false
	let escapeToReport: ConfinedPathEscapeError | undefined
	let publishedIdentity: PublishedIdentity | undefined
	// Whether the post-commit re-check at the publish site has already answered for this
	// name on its way out. The teardown below asks the same question about the same name,
	// and by then the name may carry the file that re-check restored rather than the one
	// this write published, so it is not a question the teardown may answer twice.
	let escapeUndoneInHandler = false

	// Variables to hold the actual paths of temp files if they are created.
	let actualTempNewFilePath: string | null = null
	let actualTempBackupFilePath: string | null = null

	try {
		// Resolve the publish target under the lock: the peer has committed by now, so
		// the strict dangling-link rejection still applies to a real dangling link. It
		// must stay inside the protected block, otherwise a rejection here leaves the
		// advisory lock held until the stale timeout for every other writer.
		try {
			resolvedTargetPath = await resolvePublishTarget(absoluteFilePath)
		} catch (targetError: unknown) {
			// A dangling alias is not always an absent file: an interrupted EPERM-
			// fallback commit renamed the canonical referent to its backup and died
			// before the replacement rename, which leaves every write through the
			// alias rejected while the content sits recoverable beside the lock key.
			// The recovery pass runs first: an orphaned backup next to an absent
			// canonical path is restored, and only a still-unresolvable target keeps
			// the strict rejection. A dangling link with no recoverable backup gets
			// the same rejection it always got.
			const recovery = await recoverInterruptedReplacement(lockKey).catch(() => undefined)
			if (!recovery?.foundLeftovers) {
				throw targetError
			}
			options?.trace?.({ stage: "recover", detail: recovery.restoredFrom ?? "cleaned-leftovers" })
			resolvedTargetPath = await resolvePublishTarget(absoluteFilePath)
		}

		// The key was computed before the lock was taken, but the publish target is resolved
		// under it: a symlink retargeted in between means this writer holds the OLD referent's
		// lock and would merge into the new one. Re-derive the key and move to it before
		// staging, so every writer through the current referent queues behind the same lock.
		for (let attempt = 0; attempt < 3; attempt++) {
			const recomputedLockKey = await resolveLockKey(absoluteFilePath)
			if (recomputedLockKey === lockKey) {
				break
			}
			if (confinementRoot !== undefined) {
				const scopeRoot = (await _resolveScopeRoot(confinementRoot)).root
				_assertWithinScope(absoluteFilePath, (await _resolveScopeRoot(recomputedLockKey)).root, scopeRoot)
			}
			await releaseLock()
			releaseLock = async () => {}
			lockKey = recomputedLockKey
			releaseLock = await acquireFileLock(lockKey)
			resolvedTargetPath = await resolvePublishTarget(absoluteFilePath)
		}
		if ((await resolveLockKey(absoluteFilePath)) !== lockKey) {
			throw new Error(
				`safeWriteJson: refusing to publish ${absoluteFilePath}: the resolved target kept changing while acquiring the lock`,
			)
		}

		// The check above compares two derivations of the path the caller named, so it cannot see an alias that
		// moves to a different referent and back while the lock is held: the pre-lock key, the re-derivation and
		// this last look at the spelling all agree on the alias's own key, while the publish target resolved in
		// between still names the other file. Deriving the key of the target actually captured, and requiring it
		// to be the key this write holds, is what stops the commit rename from landing on a file whose lock was
		// never taken. It runs before the recovery pass below, which takes resolvedTargetPath and would otherwise
		// restore an orphaned backup beside the wrong file, and before anything is staged beside it.
		if ((await resolveLockKey(resolvedTargetPath)) !== lockKey) {
			throw new Error(
				`safeWriteJson: refusing to publish ${absoluteFilePath}: the captured target ${resolvedTargetPath} is not locked under ${lockKey}`,
			)
		}

		// Confinement, if the caller declared a scope. Both sides are canonicalized the
		// same way: the publish target is resolved through symlinks, and a target that
		// does not exist yet still carries the alias components of the path it was
		// given. This runs before the merge read and before anything is staged, so a
		// rejected write leaves nothing behind. It is also the LAST confinement
		// decision of this write: it decides the final component as it resolves here,
		// and an ancestor directory replaced by a link between this point and the
		// commit rename below is outside its reach, because the rename takes a path and
		// re-resolves the tree at rename time. See the confineTo option doc for what the
		// two outcomes of that window are and why neither is claimed by this option.
		if (confinementRoot !== undefined) {
			const scopeRoot = (await _resolveScopeRoot(confinementRoot)).root
			_assertWithinScope(absoluteFilePath, (await _resolveScopeRoot(resolvedTargetPath)).root, scopeRoot)
		}

		// Heal any state an interrupted previous write left behind: an absent
		// canonical path with an orphaned backup, or leftover replacement
		// files. Runs first so a merge callback reads the restored content.
		const recovery = await recoverInterruptedReplacement(resolvedTargetPath).catch((error: unknown) => {
			const code = getErrorCode(error) ?? "unknown"
			options?.trace?.({ stage: "recover", detail: `failed:${code}` })
			throw error
		})
		if (recovery.foundLeftovers) {
			options?.trace?.({ stage: "recover", detail: recovery.restoredFrom ?? "cleaned-leftovers" })
		}

		// If a merge callback was provided, read the current file under the lock
		// and let the caller merge before we write. Must be inside try/finally
		// so a throwing merge still releases the lock.
		if (options?.merge) {
			let existing: unknown = null
			try {
				existing = JSON.parse(await fs.readFile(resolvedTargetPath, "utf8"))
			} catch (error: unknown) {
				const code = getErrorCode(error)
				if (!(error instanceof SyntaxError) && code !== "ENOENT") {
					throw error
				}
			}
			data = options.merge(existing, data)
		}

		// Step 1: Write data to a new temporary file and flush it to storage,
		// making a best-effort flush before committing the replacement.
		options?.trace?.({ stage: "write-start" })
		actualTempNewFilePath = createTempFilePath(resolvedTargetPath, "new")

		// Staging, the commit rename, the EPERM fallback's two renames and the rollback all take
		// resolvedTargetPath - one resolved string for the whole publication. Staging beside the
		// raw path when the target is a link's referent would make the commit rename cross
		// filesystems, and mixing the two spellings is how a publish ends up beside the link
		// it meant to replace.

		await _streamDataToFile(actualTempNewFilePath, data, options?.prettyPrint)

		// The bytes this write publishes identify the file a post-commit escape undo may
		// remove. They are read after the staged file is written - before it there is nothing
		// to read, and reading early failed with ENOENT on every confined write that reached
		// the publish - and before the mode copy below, so a restrictive target mode cannot
		// turn this read into a failure. A read failure aborts the write: publishing without
		// the bytes would leave the undo unable to verify (and remove) an escaped file.
		if (confinementRoot !== undefined) {
			stagedBytes = await fs.readFile(actualTempNewFilePath)
			// The commit rename below replaces whatever file sits at the publish target. If that name
			// is later found outside the declared scope, the undo removes this write's file and the
			// file the rename displaced is gone with it, so its bytes are read here - before the
			// rename - and put back by the undo. A name that is absent or unreadable reads as
			// nothing to restore, which costs the restore and not the write. The copy is held in
			// memory for the length of a confined write, which is the cost of not widening the
			// publish into the two-step rename the EPERM fallback below already knows.
			// The mode is read beside the bytes, from the same name, before the commit rename
			// replaces it: one extra stat on a confined write. A mode that will not answer is
			// recorded as none rather than guessed at, and the restore then creates with the
			// mode an ordinary creation gives.
			displacedMode = await fs.stat(resolvedTargetPath).then(
				(current) => current.mode & 0o777,
				() => undefined,
			)
			displacedBytes = await fs.readFile(resolvedTargetPath).catch(() => undefined)
		}

		// CWE-732: the commit rename below lands the staged file onto the target, so the
		// file that survives carries the staged file's mode, not the target's. A 0o600
		// target would otherwise be published 0o644 from the umask-derived default. The
		// #1912 head (085fbf85e) carries this step for the same function; the blob main
		// brought in does not, and without it the two resolutions differ on a permission
		// property and the row that pins it can only pass on one platform.
		// The flush opens the staged file with r+; it runs before the copied mode lands,
		// because a restrictive target mode (0444/0400) applied first would deny that
		// descriptor and silently skip the flush the publish depends on.
		await _flushFileToDisk(actualTempNewFilePath)

		const targetModeState = await _copyTargetMode(resolvedTargetPath, actualTempNewFilePath)

		// Step 2: Commit the replacement with a single atomic rename. The
		// committed target stays in place until this rename lands, so a
		// process exit before or during the commit can no longer leave the
		// canonical path absent.
		try {
			options?.trace?.({ stage: "replacement-rename" })
			await fs.rename(actualTempNewFilePath, resolvedTargetPath)
		} catch (renameError: unknown) {
			if (getErrorCode(renameError) !== "EPERM") {
				throw renameError
			}

			// A single rename over a file that a reader holds open fails with
			// EPERM on Windows, so fall back to the two-step replacement:
			// rename the target to a backup, then the replacement into place.
			// The rollback in the catch below restores the backup when the
			// second rename fails, and the recovery pass at the start of the
			// next write repairs a crash between the two renames.
			options?.trace?.({ stage: "backup-rename", detail: "eperm-fallback" })
			actualTempBackupFilePath = createTempFilePath(resolvedTargetPath, "bak")
			await fs.rename(resolvedTargetPath, actualTempBackupFilePath)
			options?.trace?.({ stage: "replacement-rename", detail: "eperm-fallback" })
			await fs.rename(actualTempNewFilePath, resolvedTargetPath)
		}

		// If we reach here, the new file is successfully in place.
		// The original actualTempNewFilePath is now the main file, so we shouldn't try to clean it up as "temp".
		// Mark as "used" or "committed"
		actualTempNewFilePath = null
		// The commit has landed: from here the backup is a copy of superseded content,
		// never a restore source. Renaming it back after this point would put the older
		// bytes where a reader may already have consumed the committed ones.
		committedBeforeTeardown = true

		// A target this write created gets the mode a new file would have had; a target that was
		// already there keeps the mode _copyTargetMode copied, and a target whose mode could
		// not be read keeps the staged mode rather than guessing at one.
		if (targetModeState === "absent") {
			await _applySharedModeToNewlyPublished(resolvedTargetPath)
		}

		options?.trace?.({ stage: "write-complete" })

		// The identity this write landed is recorded after the last thing this write itself does to
		// the published inode - the commit rename, and the mode it applies to a file it created
		// - and before anything is decided about it. The escape-undo runs later still, when the
		// name has moved and anything could have happened to it, and it needs more than the
		// content to prove that the file in front of it is the one this write published.
		if (confinementRoot !== undefined) {
			publishedIdentity = await _recordPublishedIdentity(resolvedTargetPath)
		}

		// Fail-closed confinement re-check. The check above decides the target as it
		// resolves at check time; publication takes a path and re-resolves the tree
		// at commit time, so an ancestor directory replaced by a link inside that
		// window would publish outside the declared scope. Re-resolve after the
		// commit: if the bytes landed outside, undo by removing exactly the file
		// this write published at the escaped location (never a same-named file a peer
		// placed there after the commit) and report the escape. The peer's swap itself is
		// left as the peer made it. (A swapped-in directory
		// that already carried a target file is not stopped earlier here: the commit rename
		// replaces the file it lands on, so the undo below is what keeps the escaped publish
		// from leaving our bytes in place of somebody else's.)
		if (confinementRoot !== undefined) {
			const publishedPath = (await _resolveScopeRoot(resolvedTargetPath)).root
			const scopeRoot = authorizedScopeRoot?.root ?? (await _resolveScopeRoot(confinementRoot)).root
			try {
				_assertWithinScope(absoluteFilePath, publishedPath, scopeRoot)
				// Spelling is not containment: compare the authorized root's identity with
				// what sits at that spelling now. A rename-away plus a new directory of the
				// same name keeps every relative check passing while the committed bytes sit
				// in a different directory than the one this write authorized under its lock.
				const authorized = authorizedScopeRoot
				if (authorized) {
					const liveRoot = await fs.stat(authorized.identityOf, { bigint: true }).catch(() => undefined)
					if (!liveRoot || liveRoot.dev !== authorized.dev || liveRoot.ino !== authorized.ino) {
						throw new ConfinedPathEscapeError(absoluteFilePath, publishedPath, authorized.root)
					}
				}
			} catch (escapeError) {
				// Undo only the file this write published, never a same-named file a peer
				// placed there after the commit, nor a peer's rewrite of that name.
				// From here the publish site owns the answer about this name: it either removed
				// this write's file or declined to, and it has already made its offer for the
				// displaced content. The teardown must not answer twice about a file it no
				// longer describes.
				escapeUndoneInHandler = true
				const removedOurs = await undoEscapedPublish(
					publishedPath,
					stagedBytes,
					publishedIdentity,
					displacedBytes,
					displacedMode,
				)
				// Our bytes are off the escaped name now, so the file the commit rename displaced goes
				// back onto it: an escaped write cannot leave a preexisting outside target absent. When
				// the undo did not remove our file - because a peer's file sits there, or because the
				// unlink was refused - the caller writes nothing, and the undo has already made its
				// own offer for the displaced content and logged whatever came of it.
				if (removedOurs) {
					await _restoreDisplacedTarget(publishedPath, displacedBytes, displacedMode)
				}
				throw escapeError
			}
		}

		// Step 3: If a backup was created, attempt to delete it.
		if (actualTempBackupFilePath) {
			try {
				await fs.unlink(actualTempBackupFilePath)
				// Mark backup as handled
				actualTempBackupFilePath = null
			} catch (unlinkBackupError) {
				// Log this error, but do not re-throw. The main operation was successful.
				// actualTempBackupFilePath remains set, indicating an orphaned backup.
				console.error(
					`Successfully wrote ${absoluteFilePath}, but failed to clean up backup ${actualTempBackupFilePath}:`,
					unlinkBackupError,
				)
			}
		}
	} catch (originalError) {
		console.error(
			`Operation failed for ${resolvedTargetPath ?? absoluteFilePath}: [Original Error Caught]`,
			originalError,
		) // A confinement escape is reported as the escape, not as whatever the teardown
		// surfaced: re-resolve the publish target, and if the committed bytes landed outside
		// the declared scope, remove exactly the file this write published there and report
		// ConfinedPathEscapeError. undoEscapedPublish compares the staged bytes first, so a
		// peer's file at the same name - including a backup this rollback just restored -
		// is left alone. Errors that are not an escape keep their own type.
		if (confinementRoot !== undefined && resolvedTargetPath !== undefined) {
			let publishedPath: string | undefined
			try {
				publishedPath = (await _resolveScopeRoot(resolvedTargetPath)).root
				_assertWithinScope(absoluteFilePath, publishedPath, (await _resolveScopeRoot(confinementRoot)).root)
			} catch (checkError: unknown) {
				if (checkError instanceof ConfinedPathEscapeError && publishedPath !== undefined) {
					// This undo is an undo of a publish. When the failure landed before the commit
					// rename, nothing was published at the escaped name, and a byte-identical file
					// that was already sitting there is somebody else's file: removing it would
					// delete a file this write never wrote.
					if (committedBeforeTeardown && !escapeUndoneInHandler) {
						// No restore here, and no second undo once the publish site has answered for
						// this name. This branch is the guard for a failure that landed elsewhere than
						// the publish site. An escape the post-commit re-check saw there was undone
						// there, and what sits at the name now is the file that re-check put back: the
						// second undo would judge it by this write's staged bytes, and restored content
						// that equals what this write staged passes that test and would be deleted.
						await undoEscapedPublish(publishedPath, stagedBytes, publishedIdentity)
					}
					// The escape is the error the caller learns, but it must not be reported with
					// this write's own leftovers still on disk. The rollback and the staged-file
					// cleanup further down run first, and the escape is rethrown after them.
					escapeToReport = checkError
				}
				// A probe that could not complete is not an escape verdict: it must neither skip
				// the teardown below nor replace the error the caller already earned.
				if (!(checkError instanceof ConfinedPathEscapeError)) {
					console.error(`Confinement re-check failed for ${resolvedTargetPath}:`, checkError)
				}
			}
		}

		const newFileToCleanupWithinCatch = actualTempNewFilePath
		const backupFileToRollbackOrCleanupWithinCatch = actualTempBackupFilePath

		// Attempt rollback if a backup was made - and only while the commit has not
		// landed. After the commit rename the backup is superseded content: a rename-back
		// would replace committed bytes a reader may already have consumed. The orphaned
		// backup stays for the next writer's recovery pass, which cleans leftovers beside
		// an existing canonical file without restoring them.
		if (backupFileToRollbackOrCleanupWithinCatch && !committedBeforeTeardown) {
			try {
				// A backup only ever exists once the resolved target is fixed, so the fallback is
				// for the type, not for a reachable case; naming it here keeps the rollback and the
				// commit rename on the same resolved string.
				await fs.rename(backupFileToRollbackOrCleanupWithinCatch, resolvedTargetPath ?? absoluteFilePath)
				// Mark as handled, prevent later unlink of this path
				actualTempBackupFilePath = null
			} catch (rollbackError) {
				// actualTempBackupFilePath (outer scope) remains pointing to backupFileToRollbackOrCleanupWithinCatch
				console.error(
					`[Catch] Failed to restore backup ${backupFileToRollbackOrCleanupWithinCatch} to ${absoluteFilePath}:`,
					rollbackError,
				)
			}
		}

		// Cleanup the .new file if it exists
		if (newFileToCleanupWithinCatch) {
			try {
				await fs.unlink(newFileToCleanupWithinCatch)
			} catch (cleanupError) {
				// The staged file is often already gone: the commit rename consumed it, or an
				// earlier teardown removed it. Finding it absent is the expected outcome of a
				// failed publish, not a second failure, so it is not logged as one. Any other
				// cleanup failure is still reported.
				if (getErrorCode(cleanupError) !== "ENOENT") {
					console.error(
						`[Catch] Failed to clean up temporary new file ${newFileToCleanupWithinCatch}:`,
						cleanupError,
					)
				}
			}
		}

		// A failed rollback leaves the backup as the only committed copy.
		// Preserve it for recovery by a later writer.
		if (escapeToReport !== undefined) {
			// The teardown ran; the escape is still what the caller needs, and it outranks
			// the failure the teardown was cleaning up after.
			throw escapeToReport
		}
		throw originalError // This MUST be the error that rejects the promise.
	} finally {
		// Release the lock in the main finally block.
		try {
			// releaseLock will be the actual unlock function if lock was acquired,
			// or the initial no-op if acquisition failed.
			await releaseLock()
		} catch (unlockError) {
			// Do not re-throw here, as the originalError from the try/catch (if any) is more important.
			console.error(`Failed to release lock for ${resolvedTargetPath ?? absoluteFilePath}:`, unlockError)
		}
	}
}

/**
 * Helper function to stream JSON data to a file.
 * @param targetPath The path to write the stream to.
 * @param data The data to stream.
 * @param prettyPrint Whether to format the JSON with indentation.
 * @returns Promise<void>
 */
async function _streamDataToFile(targetPath: string, data: unknown, prettyPrint = false): Promise<void> {
	// Stream data to avoid high memory usage for large JSON objects.
	// 0o600 from creation: the staged bytes are the new content, and until the mode
	// copy retargets them they would otherwise sit world-readable under the umask -
	// a wider window than a restrictive target ever granted its own bytes.
	const fileWriteStream = fsSync.createWriteStream(targetPath, { encoding: "utf8", mode: 0o600 })

	// JsonStreamStringify traverses the object and streams tokens directly
	// The 'spaces' parameter adds indentation during streaming, not via a separate pass
	// Convert undefined to null for valid JSON serialization (undefined is not valid JSON)
	const stringifyStream = new JsonStreamStringify(
		data === undefined ? null : data,
		undefined, // replacer
		prettyPrint ? "\t" : undefined, // spaces for indentation
	)

	return new Promise<void>((resolve, reject) => {
		stringifyStream.on("error", reject)
		fileWriteStream.on("error", reject)
		fileWriteStream.on("finish", resolve)
		stringifyStream.pipe(fileWriteStream)
	})
}

/**
 * Copies the existing target's permission mode onto the staged file so the publish
 * does not silently widen it, and reports which of the three states it found: a target
 * whose mode was copied, a target that is not there yet, and a target whose mode could
 * not be read. A missing target is a fact the caller acts on - see
 * _applySharedModeToNewlyPublished - while the other two leave the write with the staged
 * file's own mode: 0o600 as staged, so a failed copy can leave the published file
 * narrower than the target had it, never wider, because the replacement protocol, not
 * the mode, is what makes the publish atomic.
 */
async function _copyTargetMode(targetPath: string, stagedPath: string): Promise<"copied" | "absent" | "unreadable"> {
	let mode: number
	try {
		const stats = await fs.stat(targetPath)
		mode = stats.mode & 0o777
	} catch (statError: unknown) {
		const code = getErrorCode(statError)
		if (code === "ENOENT" || code === "ENOTDIR") {
			// Nothing is published yet and there is no mode to inherit: the staged 0o600 is
			// the right floor while the bytes are only ours.
			return "absent"
		}
		if (code) {
			console.error(`Could not read the mode of ${targetPath} before publishing onto it:`, statError)
		}
		return "unreadable"
	}
	try {
		await fs.chmod(stagedPath, mode)
	} catch (chmodError: unknown) {
		console.error(`Failed to copy mode ${mode.toString(8)} from ${targetPath} onto ${stagedPath}:`, chmodError)
	}
	return "copied"
}

/**
 * Gives a file this write created the mode the same write would have given it before the
 * staged-file rewrite: the creation mask's answer, which the stream's private 0o600 is
 * not. The staged file stays 0o600 - until the commit its bytes are only ours - so the
 * widening happens on the published name, after the commit, and only when this write is
 * the write that created the file. Best effort, like every other permission step here:
 * the content is published and durable, and a mode this write could not widen is
 * reported, never claimed as a failure of the write.
 */
async function _applySharedModeToNewlyPublished(publishedPath: string): Promise<void> {
	// On POSIX that is 0o666 subject to the process umask, exactly what an ordinary
	// open(path, "w") of a new file produced. On win32 the mode bits carry only the
	// read-only attribute, and a file this write just created is already writable, so the
	// same outcome is stated there without pretending the umask means anything.
	const sharedMode = process.platform === "win32" ? 0o666 : 0o666 & ~process.umask()
	try {
		await fs.chmod(publishedPath, sharedMode)
	} catch (modeError: unknown) {
		console.error(
			`Published ${publishedPath}, but could not apply the mode a new file would have had (${sharedMode.toString(8)}):`,
			modeError,
		)
	}
}

/**
 * Flushes a staged file to storage before the commit rename.
 * Best effort: durability against power loss is a bonus here, process-crash
 * safety comes from the rename protocol itself, and a filesystem that
 * refuses fsync must not block the write.
 */
async function _flushFileToDisk(targetPath: string): Promise<void> {
	try {
		const handle = await fs.open(targetPath, "r+")
		try {
			await handle.sync()
		} finally {
			await handle.close()
		}
	} catch (flushError) {
		console.error(`Failed to flush ${targetPath} to storage before commit:`, flushError)
	}
}

export { safeWriteJson }
