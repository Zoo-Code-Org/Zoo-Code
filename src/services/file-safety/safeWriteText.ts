import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import { execFile } from "child_process"

import { getErrorCode } from "../../utils/errorCode"

export interface SafeWriteTextOptions {
	/**
	 * When true, preserve the old-file semantics: rename target -> backup first,
	 * then stage and commit; after a successful commit delete the backup copy.
	 * On failure the backup is never rolled back to the target: it is a copy taken
	 * before staging began, not a restore source - the teardown discards it and the
	 * original error propagates. What the target holds after a rejected write
	 * depends on where the failure landed: the original file, the staged
	 * replacement, or - if the process died between the two renames - nothing,
	 * until a later writer's recovery pass restores the orphaned backup.
	 * When false (default) the atomic rename simply replaces the target --
	 * crash-safe window is zero.
	 */
	backup?: boolean

	/**
	 * Platform override for testing.  When omitted the real process.platform
	 * value is used.  Set to "win32" or "linux" / "darwin" from tests so that
	 * both branches are reachable without needing a real Windows runner.
	 */
	platform?: string

	/**
	 * Custom execFile runner for testing (e.g. vi.fn).  When omitted the real
	 * child_process.execFile is used.
	 */
	execFileRunner?: typeof execFile

	/**
	 * Pre-written temp path to use for the commit phase.  When provided,
	 * safeWriteText skips creating its own staging file and uses this path
	 * instead (it still fsyncs before rename).  Useful when a caller has
	 * already written data to a temp file via a custom stream.
	 */
	tempPath?: string

	/**
	 * Commit only if the target name does NOT exist at commit time.
	 * rename(2) has no no-replace form - it silently displaces a target that another
	 * writer created after the caller's absence check - so the commit is done with
	 * link(2) instead, which fails EEXIST for an existing name (and does not follow a
	 * symlink placed at that name). A conditional create therefore cannot overwrite a
	 * file it never saw.
	 */
	failIfExist?: boolean

	/**
	 * The publish target the caller already authorized.
	 * A caller that checks workspace containment and then calls this primitive resolves
	 * the path twice: once for its own decision and once here. If a link is swapped in
	 * between the two, the decision was about a different file than the one published.
	 * Passing the authorized value makes that drift fatal instead of silent.
	 */
	expectedResolvedPath?: string

	/**
	 * The directories the caller walked when it authorized this target, with the
	 * (dev, ino) identity each had at that moment.
	 *
	 * expectedResolvedPath pins the NAME this write publishes; it cannot see a parent
	 * directory being replaced by a link between the caller's containment check and the
	 * commit. Re-checking the ancestor identities immediately before the commit makes a
	 * swapped parent fatal too: the publish then aborts instead of writing through the new
	 * link. Node has no descriptor-relative rename, so a swap that lands after this check
	 * and before the rename is not eliminable here - it narrows the window to the commit
	 * itself rather than the whole guard.
	 * The identity check is paired with a realpath comparison: moving a directory
	 * preserves (dev, ino), and replacing its old name with a symlink to the moved
	 * location keeps stat() matching while sending the commit to the new location.
	 * The name must still resolve to the authorized location, not merely to the
	 * same inode.
	 */
	expectedAncestorIdentities?: DirectoryIdentity[]
	/**
	 * Synchronous cancellation verdict, consulted once: after the last awaited check the publish
	 * performs and immediately before the link or rename that commits it. It has to be synchronous,
	 * because it runs in the gap between the final look at the staging name and the commit - awaiting
	 * a verdict there would reopen the window the position is meant to close. Throwing refuses the
	 * publish the way a failed check does: nothing is committed, the staged file is removed by the
	 * teardown, the target keeps the bytes it already had, and the error reaches the caller unchanged.
	 */
	beforeCommit?: () => void
}

/** One directory's on-disk identity, read with bigint stats so NTFS 64-bit values survive. */
export type DirectoryIdentity = {
	dir: string
	dev: bigint
	ino: bigint
}

/**
 * The backup copy could not be created AND the partial copy could not be removed.
 * The write failed either way, but the leftover is a copy of the previous content that
 * is still on disk: its path travels on the error so the caller can remove it, instead
 * of the cleanup silently discarding the only reference to it.
 */
export class OrphanedBackupError extends Error {
	readonly orphanedBackupPath: string
	readonly originalError: unknown
	readonly cleanupError: unknown
	constructor(backupPath: string, targetPath: string, cause: unknown, cleanupError: unknown) {
		super(_orphanedBackupMessage(targetPath, backupPath, cause, cleanupError), { cause })
		this.name = "OrphanedBackupError"
		this.orphanedBackupPath = backupPath
		this.originalError = cause
		this.cleanupError = cleanupError
	}
}

/**
 * The write committed and the content is published, but the pre-write backup could not be
 * removed after two attempts (a transient handle - antivirus scanner, indexer - usually
 * causes this). Returning success would hide a stale copy of the previous content that
 * only a recovery tool can find, so the path travels on this error instead.
 */
export class OrphanedPublishedBackupError extends Error {
	readonly publishedPath: string
	readonly orphanedBackupPath: string
	readonly cleanupError: unknown

	constructor(targetPath: string, backupPath: string, cleanupError: unknown) {
		const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
		super(
			`safeWriteText: the content was published at ${targetPath}, but the pre-write copy at ${backupPath} ` +
				`could not be removed (${reason}). The copy is still on disk and should be removed by the caller or a recovery tool.`,
			{ cause: cleanupError },
		)
		this.name = "OrphanedPublishedBackupError"
		this.publishedPath = targetPath
		this.orphanedBackupPath = backupPath
		this.cleanupError = cleanupError
	}
}

function _orphanedBackupMessage(targetPath: string, backupPath: string, cause: unknown, cleanupError: unknown): string {
	const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
	return (
		`safeWriteText: could not create the backup of ${targetPath} (${reason(cause)}), and the ` +
		`partial copy at ${backupPath} could not be removed (${reason(cleanupError)}). The copy is ` +
		`still on disk and must be deleted.`
	)
}

/**
 * A caller-supplied staging path that is not a file this write may publish: it
 * sits outside the target's directory (so the commit rename would cross
 * filesystems) or is not a regular file. Rejecting it before any write keeps the
 * target from being replaced by whatever the path points at.
 */
export class StagingPathError extends Error {
	readonly stagingPath: string

	constructor(message: string, stagingPath: string) {
		super(message)
		this.name = "StagingPathError"
		this.stagingPath = stagingPath
	}
}

/**
 * The commit rename succeeded but the parent-directory fsync did not, so the
 * directory entry is not known to be durable. The content is at the target; the
 * caller cannot assume it survives a crash. Reported as its own error so a
 * successful return never claims durability the filesystem did not grant.
 */
export class PostCommitDurabilityError extends Error {
	readonly targetPath: string

	constructor(targetPath: string, cause: unknown, copiedTargetFsync = false) {
		super(
			copiedTargetFsync
				? "The exclusive copy committed but the copied target could not be fsynced -- the content is at the target path reported on this error, and it may not survive a crash on a volume without hard links."
				: "The rename committed but the parent directory could not be fsynced -- the content is at the target path reported on this error, and the directory entry may not be durable.",
			{ cause },
		)
		this.name = "PostCommitDurabilityError"
		this.targetPath = targetPath
	}
}

/**
 * A conditional create (failIfExist) found a target at commit time. The write is
 * refused without touching it: whatever is at the path was created by someone else
 * and stays exactly as it is.
 */
export class TargetExistsError extends Error {
	readonly targetPath: string
	constructor(targetPath: string) {
		super(`A file already exists at ${targetPath} -- the no-replace commit refused it.`)
		this.name = "TargetExistsError"
		this.targetPath = targetPath
	}
}

/**
 * A conditional create (failIfExist) found that the volume hosting the target has
 * no atomic no-replace primitive: link(2) reported that hard links do not exist
 * here, and publishing by copy would put bytes at the final name that readers can
 * observe mid-copy. Nothing is published - the write fails closed so a retry on a
 * capable volume (or a caller that accepts non-atomic publication) decides.
 */
export class UnsupportedFilesystemError extends Error {
	readonly targetPath: string
	constructor(targetPath: string, cause: unknown) {
		super(
			`Filesystem hosting ${targetPath} has no atomic no-replace commit primitive -- the guarded create refused to publish by copy.`,
			{ cause },
		)
		this.name = "UnsupportedFilesystemError"
		this.targetPath = targetPath
	}
}

/**
 * The path resolved to something other than the target the caller authorized.
 * Nothing is staged or published: a link swapped in after the caller's containment
 * check would otherwise send the write to a file that check never covered.
 */
export class TargetMovedError extends Error {
	readonly authorizedPath: string
	readonly resolvedPath: string
	constructor(authorizedPath: string, resolvedPath: string) {
		super(
			`The write was authorized for ${authorizedPath}, but that path now resolves to ${resolvedPath} -- nothing was published.`,
		)
		this.name = "TargetMovedError"
		this.authorizedPath = authorizedPath
		this.resolvedPath = resolvedPath
	}
}

/**
 * A directory the caller walked on its way to the authorized target is no longer the
 * directory it was: it was removed, replaced, or turned into a link to somewhere else.
 * Publishing through it would act on a decision that was never made about the file now
 * reachable there, so the commit is aborted.
 */
export class AncestorReplacedError extends Error {
	readonly directory: string
	constructor(directory: string, reason: string) {
		super(`A directory on the authorized path (${directory}) ${reason} -- nothing was published.`)
		this.name = "AncestorReplacedError"
		this.directory = directory
	}
}
// -- helpers ---------------------------------------------------------------

/** Generate a unique temp file name in the given directory. */
function _tempName(dir: string, prefix: string): string {
	return path.join(dir, "." + prefix + "_" + Date.now() + "_" + Math.random().toString(36).substring(2) + ".tmp")
}

/** Create a private per-write staging sub-directory inside *dir*. The name is
 * unique per write, so concurrent writes never collide on their temp names and
 * never remove a staging directory another write is still using: with one shared
 * name, one write's best-effort rmdir could delete the directory another write
 * had just created but not yet opened, failing its openSync with ENOENT. */
function _stagingDir(dir: string): string {
	const sd = path.join(dir, ".file-safety-staging_" + Date.now() + "_" + Math.random().toString(36).substring(2))
	// mode:0o700 protects a freshly created staging dir; the best-effort chmod
	// repairs a pre-existing one (mkdirSync with recursive:true never chmods an
	// existing directory), so staged temp files are never group/world readable.
	fsSync.mkdirSync(sd, { recursive: true, mode: 0o700 })
	try {
		fsSync.chmodSync(sd, 0o700)
	} catch {
		// best-effort: chmod denied or unavailable; a fresh dir was still
		// created with the requested mode
	}
	return sd
}

/** Save the DACL of *srcPath* to a dump file on Windows.
 * Returns true when the dump was written successfully; false otherwise.
 * Never throws — callers treat failure as "skip DACL handling". */
async function _saveDaclWindows(srcPath: string, dumpPath: string, execFileRunner?: typeof execFile): Promise<boolean> {
	const runner = execFileRunner ?? execFile
	try {
		await new Promise<void>((resolve, reject) => {
			runner("icacls", [srcPath, "/save", dumpPath, "/T"], { windowsHide: true }, (err) =>
				err ? reject(err) : resolve(),
			)
		})
		return true
	} catch {
		return false
	}
}

/** Restore a DACL dump onto *dirPath* on Windows.
 * Best-effort: content is already committed, so failure is non-fatal. */
async function _restoreDaclWindows(dirPath: string, dumpPath: string, execFileRunner?: typeof execFile): Promise<void> {
	const runner = execFileRunner ?? execFile
	try {
		await new Promise<void>((resolve, reject) => {
			runner("icacls", [dirPath, "/restore", dumpPath], { windowsHide: true }, (err) =>
				err ? reject(err) : resolve(),
			)
		})
	} catch {
		// best-effort; content already committed
	}
}

// -- public API ------------------------------------------------------------

/**
 * Resolve the publish target: the symlink referent when the given path is an
 * existing symlink, the path itself otherwise. Only ENOENT (target absent yet)
 * may fall back to the given path; any other resolution error (EACCES, EIO, ...)
 * propagates so a broken or unreadable symlink is never written through its
 * link path. Callers that stage a temp file themselves must stage it beside
 * the resolved path: the commit is a rename onto the referent, and a rename
 * across filesystems fails with EXDEV.
 */
export async function resolvePublishTarget(absoluteFilePath: string): Promise<string> {
	return fs.realpath(absoluteFilePath).catch(async (error: unknown) => {
		if (getErrorCode(error) !== "ENOENT") throw error
		// ENOENT also covers a dangling symlink, which must never be written through.
		// Only a lstat that also reports the path as absent may fall back to the
		// given path; a real lstat failure (EACCES, EIO) says nothing about whether
		// the path is a link, so falling back would write through a link we were
		// simply not allowed to inspect.
		const linkStat = await fs.lstat(absoluteFilePath).catch((lstatError: unknown) => {
			if (getErrorCode(lstatError) === "ENOENT") return undefined
			throw lstatError
		})
		if (linkStat?.isSymbolicLink()) throw error
		return await canonicalizeNearestAncestor(absoluteFilePath)
	})
}

/**
 * Canonicalize the parent directory and re-join the basename. fs.realpath
 * canonicalizes every component, including a symlinked ancestor directory or a
 * Windows 8.3 short name, so a lock key must be canonical even when the file
 * itself is not there yet -- otherwise the key for one file depends on whether
 * the file exists when the key is computed, and two writers take two locks.
 */

async function canonicalDirKey(absoluteFilePath: string): Promise<string> {
	const dirPath = path.dirname(absoluteFilePath)
	// Walk up to the nearest ancestor that EXISTS, canonicalize that, and re-join the
	// components that are not there yet. Falling back to the unresolved spelling of the
	// whole parent - what a single realpath(...).catch(() => dirPath) used to do - makes
	// the key depend on whether the directory happens to exist: a writer whose parent is
	// already there canonicalizes through a symlinked ancestor (or a short name) while a
	// writer racing to create the same directory gets the literal spelling, so the two
	// take different locks for one file and a read-modify-write loses one side.
	// A realpath failure that is not "not there yet" says nothing about the canonical
	// form, so it is propagated rather than papered over with a key that may be wrong.
	// The asymmetry with canonicalLockPath is deliberate and undecided: that helper also
	// treats ENOTDIR as "not there yet" and returns a key, so the two consumers of one
	// path answer differently to the same inspection failure. Measured on WSL Ubuntu
	// (ext4, node v22.23.4) with a regular file standing where a directory component
	// should be: this one rejects ENOTDIR, that one keys at the re-joined lexical
	// spelling. Both halves are pinned in fileLock.canonicalKey.spec.ts; neither is
	// claimed here to be the correct answer, and moving either half is a decision.
	let cursor = dirPath
	const missing: string[] = []
	for (;;) {
		const canonical = await fs.realpath(cursor).catch((error: unknown) => {
			if (getErrorCode(error) === "ENOENT") return undefined
			throw error
		})
		if (canonical !== undefined) {
			return path.join(canonical, ...missing.reverse(), path.basename(absoluteFilePath))
		}
		missing.push(path.basename(cursor))
		const parent = path.dirname(cursor)
		if (parent === cursor) {
			// Every component up to the root is missing: there is nothing to canonicalize
			// against, and the literal path is the only key left.
			return path.join(dirPath, path.basename(absoluteFilePath))
		}
		cursor = parent
	}
}

/**
 * Canonicalize the nearest EXISTING ancestor and re-append the missing components.
 * The guard hands back a pin produced exactly this way (guardedWrite#realpathNearest),
 * so an absent target has to resolve identically here: a lexical fallback differs from
 * that pin whenever an ancestor is a symlink, and the create would then abort with
 * TargetMovedError even though nothing moved.
 */
async function canonicalizeNearestAncestor(absoluteFilePath: string): Promise<string> {
	const missing: string[] = []
	let cursor = absoluteFilePath
	for (;;) {
		try {
			const realPath = await fs.realpath(cursor)
			return missing.length > 0 ? path.join(realPath, ...missing.reverse()) : realPath
		} catch (error: unknown) {
			const code = getErrorCode(error)
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				// A real inspection failure (EACCES, EIO) says nothing about the path's
				// identity. Returning a lexical key here would silently canonicalize a
				// different path than the guard's pin, so fail closed instead.
				throw error
			}
			const parent = path.dirname(cursor)
			if (parent === cursor) return absoluteFilePath
			missing.push(path.basename(cursor))
			cursor = parent
		}
	}
}

/**
 * Lock key for a publish target: the symlink referent when the path is an
 * existing symlink, the path itself otherwise. Unlike resolvePublishTarget this
 * tolerates a dangling link, because the lock key has to be computable while a
 * peer writer is mid-commit (backup mode renames the referent away and back).
 * The walk is bounded so a two-link cycle terminates, and every key it returns is
 * canonicalized through canonicalDirKey.
 */
export async function resolveLockKey(absoluteFilePath: string): Promise<string> {
	try {
		return await canonicalDirKey(await resolvePublishTarget(absoluteFilePath))
	} catch {
		// A real readlink throws for anything that is not a link, so a normal chain
		// ends the walk. Two links that point at each other never would, so the
		// walk is bounded and callers use the key they actually reached.
		let key = absoluteFilePath
		for (let depth = 0; depth < 8; depth++) {
			const target = await fs.readlink(key).catch(() => undefined)
			if (target === undefined) return await canonicalDirKey(key)
			key = await canonicalDirKey(path.resolve(path.dirname(key), target))
		}
		return await canonicalDirKey(key)
	}
}

/**
 * The identity of a staging name at the moment it passed validation.
 *
 * Device and inode are not a complete identity on a filesystem that hands the inode it just
 * released to the next file created in the same directory. Measured on a Linux ext4 /tmp:
 * after unlinking the staging name and writing it again, dev and inode were identical before
 * and after in 5 of 5 probes (ino 67108891 on both sides), and the length matched too when
 * the peer wrote the same number of bytes. Length and modification time are therefore part of
 * the record, because a replacement moves mtime even when it keeps the length (measured:
 * .069261207 to .129259435 for an identical 12-byte payload). ctime is deliberately left out:
 * this write moves ctime between the record and the commit look by running fchmodSync on the
 * staging fd, which leaves mtime alone (measured: ctime .7250116 to .773011, mtime unchanged),
 * so comparing ctime would refuse every write that had to preserve an existing target mode.
 * The same four fields are what the sibling safeWriteJson already compares.
 */
type StagingIdentity = { dev: number; ino: number; size: number; mtimeMs: number }

/**
 * Re-checks the staging name against the identity recorded when it passed validation. A
 * name a caller handed us is a name that caller - or anybody else - can replace
 * afterwards, and both the permission pass and the commit below act on whatever the name
 * denotes at their own moment. A link, a different inode, a re-created name carrying other
 * bytes, or a vanished name all fail the same way: the staging path is refused and nothing is
 * published.
 */
async function _assertStagingUnchanged(supplied: string, identity: StagingIdentity, stage: string): Promise<void> {
	const now = await fs.lstat(supplied).catch((error: unknown) => {
		if (getErrorCode(error) === "ENOENT") {
			throw new StagingPathError(
				`Staging file disappeared before ${stage}: ${supplied} is no longer there`,
				supplied,
			)
		}
		throw error
	})
	if (
		now.isSymbolicLink() ||
		!now.isFile() ||
		now.dev !== identity.dev ||
		now.ino !== identity.ino ||
		now.size !== identity.size ||
		now.mtimeMs !== identity.mtimeMs
	) {
		throw new StagingPathError(
			`Staging file changed before ${stage}: ${supplied} is no longer the regular file that was validated`,
			supplied,
		)
	}
}

export async function safeWriteText(
	filePath: string,
	content: string | Uint8Array,
	options?: SafeWriteTextOptions,
): Promise<void> {
	const absoluteFilePath = path.resolve(filePath)

	// Resolve the symlink referent (see resolvePublishTarget).
	const targetPath = await resolvePublishTarget(absoluteFilePath)

	// The caller authorized a specific resolved path; publishing at a different one
	// would act on a decision that was never made about this file.
	if (options?.expectedResolvedPath && path.resolve(options.expectedResolvedPath) !== targetPath) {
		throw new TargetMovedError(options.expectedResolvedPath, targetPath)
	}

	const dirPath = path.dirname(targetPath)

	// Ensure parent directory exists (mirrors safeWriteJson behaviour).
	await fs.mkdir(dirPath, { recursive: true })
	await fs.access(dirPath)

	// Create the staging directory only when we generate the temp file there: a caller
	// that hands over its own staging name must not be left with an empty
	// .file-safety-staging directory beside its target. No production caller passes
	// tempPath today - guardedWrite stages inside the directory this function makes,
	// and safeWriteJson borrows only resolveLockKey and resolvePublishTarget from
	// this module, never the publish itself - so the option is
	// waiting for the unit that gives it a consumer, and the branch below is written
	// for that consumer rather than for a caller that exists now. Track the directory
	// this write created so its cleanup removes its own directory, not a shared one.
	let stagingDir: string | null = null
	let tempPath: string
	let stagingIdentity: StagingIdentity | undefined
	// Whether the commit rename has consumed the staging file. Cleanup is allowed to unlink
	// the staging path only while this write still owns it: after the rename the name belongs to
	// whatever is filed under it next, and a caller-supplied staging name is reused by the next
	// write to the same target.
	let stagingCommitted = false
	if (options?.tempPath) {
		// A caller-supplied staging file is only safe when it is the file this
		// write is staging, not an arbitrary path. Two properties are checked:
		// it must sit beside the resolved target (a rename across filesystems
		// fails with EXDEV, and a path elsewhere lets a caller publish an
		// unrelated file onto the target), and it must be a regular file rather
		// than a link — renaming a link over the target publishes whatever the
		// link points at, which is the same trust problem as writing through a
		// dangling symlink in resolvePublishTarget.
		const supplied = path.resolve(options.tempPath)
		// Identity, not spelling: the target side of the comparison below is canonical, because
		// resolvePublishTarget obtained it through fs.realpath, and on Windows that call expands an
		// 8.3 short name (os.tmpdir() reports the short form whenever the user directory name is
		// longer than eight characters - RUNNER~1 is the alias of the runneradmin account directory
		// on a CI runner). A staging name that only LOOKS like it sits elsewhere is therefore asked
		// of the filesystem before it is refused. The question is only asked once the two spellings
		// already disagree, so a write that lines up name-for-name gains no syscall and no new
		// failure mode. Only ENOENT is swallowed, and only because a caller that has not created its
		// staging file yet must keep today's outcome - the refusal below - rather than a realpath
		// error promoted into a new failure mode. Any other realpath failure (an ancestor that
		// cannot be read, a symlink loop) says nothing reliable about spelling, so it travels to the
		// caller unchanged rather than becoming a location error the caller cannot act on.
		let suppliedDir = path.dirname(supplied)
		let canonicalSupplied: string | undefined
		if (suppliedDir !== path.resolve(dirPath)) {
			canonicalSupplied = await fs.realpath(supplied).catch((error: unknown) => {
				if (getErrorCode(error) === "ENOENT") return undefined
				throw error
			})
			if (canonicalSupplied !== undefined) suppliedDir = path.dirname(canonicalSupplied)
		}
		if (suppliedDir !== path.resolve(dirPath)) {
			throw new StagingPathError(
				`Staging file must sit in the target's directory (${dirPath}), got ${supplied}`,
				supplied,
			)
		}
		// Naming the target is not staging it: a staging file that resolves onto
		// the publish target would let the commit rename move the target file
		// onto itself, and the fsync and permission steps below would then act on
		// the target as if it were the staged bytes.
		// The same spelling question and the same canonical answer: a caller that handed over the
		// target 8.3 short name is naming the target, not staging beside it.
		if (supplied === targetPath || canonicalSupplied === targetPath) {
			throw new StagingPathError(
				`Staging file must not name the publish target (${targetPath}), got ${supplied}`,
				supplied,
			)
		}
		const stagingStat = await fs.lstat(supplied)
		if (stagingStat.isSymbolicLink() || !stagingStat.isFile()) {
			throw new StagingPathError(
				`Staging file must be a regular file, not ${stagingStat.isSymbolicLink() ? "a symlink" : "another file type"}`,
				supplied,
			)
		}
		// The caller's own path is used as given; only the check is canonical. The identity of
		// the name that passed the checks above is recorded with it: what those checks saw was the
		// name at their own moment, and between here and the commit another process can replace
		// that name with a link, with a different file, or with nothing at all. The two
		// re-checks below - before the permission pass and immediately before the commit -
		// compare against this record, so neither step can act on an inode nobody authorized.
		stagingIdentity = {
			dev: stagingStat.dev,
			ino: stagingStat.ino,
			size: stagingStat.size,
			mtimeMs: stagingStat.mtimeMs,
		}
		tempPath = options.tempPath
	} else {
		stagingDir = _stagingDir(dirPath)
		tempPath = _tempName(stagingDir, "safeWriteText")
	}

	let backupPath: string | null = null
	let releaseBackupOnSuccess = false
	// Non-null only when the win32 step-2 block saved a successful DACL dump:
	// it gates the step-5 restore and is tracked for the cleanup unlinks.
	let daclDumpPath: string | null = null

	try {
		// -- Step 1: write content to staging temp file -------------------
		if (!options?.tempPath) {
			// Preserve the existing target's permissions: the staging file must
			// not be published wider than the file it replaces (a 0o600 target
			// must not become 0o644 through the atomic rename).
			// Encode before opening the staging file: an encoding Node cannot
			// represent must not leave a half-written temp file behind.
			// A string is encoded as UTF-8; bytes handed in by the caller (the
			// extension host encodes a document with VS Code's own codec, which
			// covers the legacy code pages Node cannot represent) are published
			// unchanged.
			const buffer = Buffer.from(content)
			let targetMode = 0o644 // default for a fresh target
			let targetExists = false
			try {
				targetMode = fsSync.statSync(targetPath).mode & 0o777
				targetExists = true
			} catch (error: unknown) {
				if (getErrorCode(error) !== "ENOENT") throw error
				// target does not exist yet - keep the default
			}
			// openSync's creation mode is narrowed by the process umask, so an
			// existing 0o664 target would be published as 0o644 through the
			// rename. Apply the existing target's exact mode on the fd, as the
			// caller-staged branch does; a fresh target keeps the default mode.
			const fd = fsSync.openSync(tempPath, "w", targetMode)
			try {
				if (targetExists) {
					fsSync.fchmodSync(fd, targetMode)
				}
				// Loop until every byte is written: writeSync can report a short
				// (partial) write, and publishing a truncated staging file would
				// commit corrupt content.
				let offset = 0
				// A zero-byte result means the filesystem stopped accepting progress;
				// advancing nothing would spin here forever and the cleanup below would
				// never run. Fail the write so the staged file is torn down instead.
				while (offset < buffer.length) {
					const written = fsSync.writeSync(fd, buffer, offset, buffer.length - offset)
					if (written <= 0) {
						throw new Error(`Staging write made no progress at offset ${offset} of ${buffer.length} bytes`)
					}
					offset += written
				}
				fsSync.fsyncSync(fd)
			} finally {
				fsSync.closeSync(fd)
			}
		} else {
			// Preserve the existing target's mode (CWE-732): the caller-staged
			// temp carries its own creation mode, and publishing it as-is would
			// widen a restrictive target (e.g. 0o600 -> 0o644) through rename.
			// The mode is applied with fchmodSync on the open fd (AFTER openSync):
			// chmodSync on the path before the open would make a read-only target
			// (0o400/0o444) fail openSync(tempPath, "r+") with EACCES.
			let targetMode: number | null = null
			try {
				targetMode = fsSync.statSync(targetPath).mode & 0o777
			} catch (error: unknown) {
				if (getErrorCode(error) !== "ENOENT") throw error
				// target does not exist yet - keep the temp's default mode
			}
			// The name is re-checked before anything is done to it here: fchmodSync below moves
			// the mode of whatever this name denotes at open time, and the rename publishes
			// whatever it denotes at commit time.
			if (stagingIdentity !== undefined) {
				await _assertStagingUnchanged(tempPath, stagingIdentity, "the mode and fsync pass")
			}
			const fd = fsSync.openSync(tempPath, "r+")
			try {
				if (targetMode !== null) {
					fsSync.fchmodSync(fd, targetMode)
				}
				fsSync.fsyncSync(fd)
			} finally {
				fsSync.closeSync(fd)
			}
		}

		// -- Step 2 (win32): save DACL BEFORE backup rename ---------------
		const platform = options?.platform ?? process.platform
		if (platform === "win32") {
			try {
				await fs.access(targetPath) // target exists?
				const dumpPath = _tempName(dirPath, "safeWriteText.acl")
				const saved = await _saveDaclWindows(targetPath, dumpPath, options?.execFileRunner)
				if (saved) {
					// Only a successfully saved dump may be restored onto the
					// committed file (step 5).
					daclDumpPath = dumpPath
				} else {
					// A failed icacls may have left a partial dump behind;
					// remove it now (best-effort) so no partial dump survives and
					// no later step can restore from it.
					await fs.unlink(dumpPath).catch(() => {})
				}
			} catch {
				// target does not exist or access failed — no DACL handling
				daclDumpPath = null
			}
		}

		try {
			// -- Step 2b: re-validate the authorized ancestry before committing --
			// The caller decided containment by walking this directory chain. A parent
			// swapped for a link to outside that chain would send the commit somewhere the
			// caller never authorized, even though expectedResolvedPath still matches (the
			// name is unchanged). Compare each recorded identity now, before anything is
			// moved into place.
			if (options?.expectedAncestorIdentities) {
				for (const expected of options.expectedAncestorIdentities) {
					const current = await fs.stat(expected.dir, { bigint: true }).catch((error: unknown) => {
						if (getErrorCode(error) === "ENOENT") {
							throw new AncestorReplacedError(expected.dir, "no longer exists")
						}
						throw error
					})
					if (current.dev !== expected.dev || current.ino !== expected.ino) {
						throw new AncestorReplacedError(expected.dir, "is no longer the directory that was authorized")
					}
					// A move preserves dev+ino, so the identity check above passes for a
					// directory that was relocated and whose old name was replaced by a
					// symlink to the moved location - stat follows that link. The commit
					// below takes path strings and would follow it too, publishing at the
					// moved location outside the chain the caller walked. Require that the
					// authorized name still resolves to the very location it named.
					// Only a vanished name is a containment violation. A transient EACCES
					// or EIO would otherwise be reported as a replaced ancestor, pointing
					// the user at a security problem that is not there - mirror the stat
					// call above, which maps only ENOENT and rethrows the rest.
					const resolvedDir = await fs.realpath(expected.dir).catch((error: unknown) => {
						const code = getErrorCode(error)
						if (code === "ENOENT" || code === "ENOTDIR") {
							return undefined
						}
						throw error
					})
					if (resolvedDir === undefined || path.resolve(resolvedDir) !== path.resolve(expected.dir)) {
						throw new AncestorReplacedError(expected.dir, "no longer resolves to the authorized location")
					}
				}
			}

			// -- Step 3 (backup:true): durable copy target -> backup ----
			if (options?.backup) {
				try {
					await fs.access(targetPath)
					backupPath = _tempName(dirPath, "safeWriteText.bak")
					// Copy, never move. Renaming the target away leaves the canonical path absent for
					// the whole commit window: readers see a missing file, and a concurrent
					// writer can create a new target that a later rollback would destroy. A copy
					// keeps the target present, so the step 4 rename is the only change to the
					// canonical path. The copy is flushed so the retained content survives a crash.
					try {
						// Create the destination BEFORE any content exists at it, with the mode fixed
						// at open time. fs.copyFile picks the destination mode itself (the platform
						// creation mask subject to umask on some platforms, the source's mode - or its
						// read-only attribute - on others), so letting it create the file would either
						// leave a restrictive target's bytes briefly readable to others, or leave the
						// copy unwritable so the fsync open below fails with EACCES. open() ignores its
						// mode argument for an existing file, so this 0o600 survives the copy on POSIX;
						// the chmod afterwards is what clears a copied read-only attribute on Windows
						// and keeps a backup of a permissive file private.
						const seedFd = fsSync.openSync(backupPath, "wx", 0o600)
						// Single close, no retry: on POSIX close(2) can release the descriptor before it
						// reports an error (and leaves its state unspecified after EINTR), so a second
						// close could release a descriptor some other operation has meanwhile reused.
						// The failure propagates; backupPath is already recorded, so the outer cleanup
						// removes the seeded file instead of leaving it beside the target.
						fsSync.closeSync(seedFd)
						await fs.copyFile(targetPath, backupPath)
						await fs.chmod(backupPath, 0o600)
						// "r+" not "r": fsync on a read-only handle is EPERM on Windows, and the same
						// flag the staged temp file uses above.
						const backupFd = fsSync.openSync(backupPath, "r+")
						try {
							fsSync.fsyncSync(backupFd)
						} finally {
							fsSync.closeSync(backupFd)
						}
					} catch (backupError: unknown) {
						// A partial backup must not outlive this attempt: it is not a complete copy
						// of anything, and once the write fails nothing else removes it. The unlink is
						// retried once (Windows reports EPERM for a file whose handle has not been
						// released yet); if it still fails the path is carried on the thrown error
						// instead of being dropped where no caller can act on it.
						const orphanPath = backupPath
						let backupCleanupError: unknown = null
						for (let attempt = 0; attempt < 2; attempt++) {
							try {
								await fs.unlink(orphanPath)
								backupCleanupError = null
								break
							} catch (cleanupError: unknown) {
								if (getErrorCode(cleanupError) === "ENOENT") {
									// Already gone: that is exactly the outcome the cleanup wanted, so stop
									// rather than unlinking the same path a second time.
									backupCleanupError = null
									break
								}
								backupCleanupError = cleanupError
							}
						}
						backupPath = null
						if (backupCleanupError !== null) {
							throw new OrphanedBackupError(orphanPath, targetPath, backupError, backupCleanupError)
						}
						throw backupError
					}
					releaseBackupOnSuccess = true
				} catch (err: unknown) {
					if (getErrorCode(err) !== "ENOENT") throw err
				}
			}

			// The last look at a caller-supplied staging name, taken immediately before it is
			// published. A name this write created itself sits inside a directory this write
			// created with 0o700 and needs no such look, which is why the check is tied to the
			// identity record rather than run on every commit.
			if (stagingIdentity !== undefined) {
				await _assertStagingUnchanged(tempPath, stagingIdentity, "the commit")
			}

			// The caller's cancellation verdict, asked after the last awaited check above and immediately
			// before the commit below. Every verdict a caller can ask on its own runs before this
			// function's own awaited I/O, so only one asked here can still stop a publish whose task was
			// cancelled while the write was staging. A refusal throws out of the commit: nothing is
			// linked or renamed, the teardown below removes the staged file, and the target keeps the
			// bytes it already had.
			options?.beforeCommit?.()

			// -- Step 4: atomic commit temp -> target ---------------------
			if (options?.failIfExist) {
				// No-replace commit: link(2) fails EEXIST when the name already exists,
				// where a rename would silently displace whatever a non-participating
				// writer put there after the caller checked. The staged copy is removed
				// once the name points at it.
				try {
					await fs.link(tempPath, targetPath)
				} catch (error: unknown) {
					const code = getErrorCode(error)
					if (code === "EEXIST") {
						throw new TargetExistsError(targetPath)
					}
					// FAT32/exFAT volumes and some SMB/network mounts have no hard links, where
					// link(2) fails EPERM/ENOTSUP/ENOSYS. The fallback this replaces published by
					// an exclusive copy directly at the final name, but a copy is not atomic:
					// readers can observe a partial file, and a crash or an EIO mid-copy leaves
					// damaged bytes under the final name with the 'already exists' verdict on
					// retry. No atomic no-replace primitive exists on those volumes, so the
					// guarded create fails closed - nothing is published and the caller learns
					// the volume cannot honor the contract.
					if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") {
						throw error
					}
					throw new UnsupportedFilesystemError(targetPath, error)
				}
			} else {
				await fs.rename(tempPath, targetPath)
			}

			if (options?.failIfExist) {
				// The target name is published at this point; the staged name is only a second
				// link to the same inode (or a copy of it). Removal is best-effort: on Windows
				// an antivirus handle can make unlink fail with EBUSY/EPERM after the content
				// is already visible, and the write must not be reported as failed for content
				// the caller can now read back.
				await fs.unlink(tempPath).catch(() => undefined)
			}

			// Marked once the commit has consumed the staging name: on the rename path the
			// rename consumed it, on the link path the removal just did. Every step after
			// this one is a post-commit step, and none of them may remove the staging path
			// or the published content.
			stagingCommitted = true
			// -- Step 4b (POSIX): fsync the parent directory so the directory entry
			// changed by the commit rename is durable, not just the file content.
			if (platform !== "win32") {
				try {
					const dirFd = fsSync.openSync(dirPath, "r")
					try {
						fsSync.fsyncSync(dirFd)
					} finally {
						fsSync.closeSync(dirFd)
					}
				} catch (error: unknown) {
					// The content rename committed, but the directory entry that
					// points at it is not known to be durable. Reporting success
					// here would let a caller believe the write survives a crash,
					// so the failure is surfaced as its own error: the caller can
					// still find the content at the target, it just cannot rely on
					// the directory entry having reached the disk.
					throw new PostCommitDurabilityError(targetPath, error)
				}
			}

			// -- Step 4c (POSIX): fsync the directories above the one step 4b just
			// fsynced, nearest first. The recursive mkdir at the top of this function can
			// create a whole chain of missing directories, and fsyncing only the target
			// directory leaves unsynced the entry in its parent that points at it, so a
			// crash can drop the parent tree with the published file inside it. fsync(2)
			// does not name which directories need the call, so the chain is walked to the
			// volume root: that is the form that does not have to guess which components
			// mkdir created. Child before parent, so a durable top implies durable
			// bottoms. Windows is skipped for the reason step 4b gives. A failure keeps
			// the meaning step 4b gave this error: the content is at the target, the
			// directory entries above it are not known to be durable.
			if (platform !== "win32") {
				try {
					// The termination test is `ancestor !== path.dirname(ancestor)`: it stops the walk on a
					// child of the volume root, so the root itself is never opened or fsynced. That is the one
					// sync this primitive cannot perform - every other component of the chain has its entry
					// synced by its parent's fsync, but an entry that this write's own recursive mkdir
					// creates directly in the root has no parent fsync behind it. safeWriteText.spec.ts:423-424
					// pins the same bound from the other side: that row asserts the ancestor is opened and the
					// directory above the ancestor is not, so widening this walk is a change to the row, not
					// only to the loop. The bound was measured rather than read off the condition (WSL2
					// Ubuntu, node v22.23.4, /tmp on ext4): the directories opened were dirPath and every
					// ancestor up to a child of the root, each opened with flag "r", fsynced and closed once,
					// strictly child before parent, and "/" never appeared in the opened set.
					for (
						let ancestor = path.dirname(dirPath);
						ancestor !== path.dirname(ancestor);
						ancestor = path.dirname(ancestor)
					) {
						const ancestorFd = fsSync.openSync(ancestor, "r")
						try {
							fsSync.fsyncSync(ancestorFd)
						} finally {
							fsSync.closeSync(ancestorFd)
						}
					}
				} catch (error: unknown) {
					throw new PostCommitDurabilityError(targetPath, error)
				}
			}

			// -- Step 5 (win32): restore DACL AFTER commit rename ---------
			// daclDumpPath is non-null only when the win32 step-2 block saved a
			// successful dump, so this gate is closed on every other platform
			// and on every failed save.
			if (daclDumpPath !== null) {
				const restoredDir = path.dirname(targetPath)
				await _restoreDaclWindows(restoredDir, daclDumpPath, options?.execFileRunner)
			}

			// -- Step 6 (backup:true): delete backup on success -----------
			if (releaseBackupOnSuccess && backupPath) {
				const orphanedBackupPath = backupPath
				let backupCleanupError: unknown = null
				// A transient handle (antivirus scanner, indexer) can block the first unlink
				// on Windows; one retry usually clears it.
				for (let attempt = 0; attempt < 2; attempt++) {
					try {
						await fs.unlink(orphanedBackupPath)
						backupCleanupError = null
						break
					} catch (cleanupError: unknown) {
						if (getErrorCode(cleanupError) === "ENOENT") {
							backupCleanupError = null
							break
						}
						backupCleanupError = cleanupError
					}
				}
				backupPath = null
				if (backupCleanupError !== null) {
					// The content is published: reporting success here would abandon a stale
					// copy of the previous content, so the failure travels as its own error.
					throw new OrphanedPublishedBackupError(targetPath, orphanedBackupPath, backupCleanupError)
				}
			}
		} finally {
			// Unlink DACL dump regardless of success/failure in this span.
			if (daclDumpPath !== null) {
				await fs.unlink(daclDumpPath).catch(() => {})
			}
		}

		// tempPath is now the committed file; no cleanup needed.

		// Best-effort: remove the now-empty staging directory. Self-staged
		// writes only, and only this write's own directory: a per-write directory
		// cannot be the one another concurrent write is still using. A failure must
		// never un-commit a published file, so the removal swallows all errors.
		if (stagingDir) {
			await fs.rmdir(stagingDir).catch(() => {})
		}
	} catch (originalError: unknown) {
		// The backup is a copy, never a restore source: whether the failure happened before
		// or after the commit rename, the copy is removed below so no stale duplicate of the
		// previous content survives next to the target.
		if (backupPath && releaseBackupOnSuccess) {
			// Nothing to restore: the backup is a copy, so the target still holds whatever
			// the commit left there - before the commit that is the pre-write content, and
			// after it the published content. Either way the copy has served its purpose
			// and must not be left beside the target where no caller can find it.
			const leftoverBackupPath = backupPath
			// The same two attempts step 6 makes on the success path: a transient handle - an antivirus
			// scanner or an indexer holding the copy that was just renamed out of the way - blocks the
			// first unlink on Windows and clears on the second. One attempt here reported a copy as left
			// behind whenever the blocker was momentary, and ENOENT on the first attempt already is the
			// outcome the removal wanted: the copy is gone, there is nothing to retry and nothing to
			// report, which is how step 6 reads it too.
			let leftoverCleanupError: unknown = null
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					await fs.unlink(leftoverBackupPath)
					leftoverCleanupError = null
					break
				} catch (cleanupError: unknown) {
					if (getErrorCode(cleanupError) === "ENOENT") {
						leftoverCleanupError = null
						break
					}
					leftoverCleanupError = cleanupError
				}
			}
			if (leftoverCleanupError !== null) {
				// The copy is on disk and this call was the only thing that knew its name, so a failed
				// removal is not swallowed whole: the path is named, with the reason the last attempt
				// gave. The error the caller receives stays the error this write earned - a cleanup
				// failure must not replace it - and the copy it left behind is now findable.
				console.error(
					`safeWriteText left the superseded backup copy at ${leftoverBackupPath} after the write failed; removing it failed:`,
					leftoverCleanupError instanceof Error ? leftoverCleanupError.message : String(leftoverCleanupError),
				)
			}
			backupPath = null
		}
		if (!stagingCommitted) {
			// The staged temp is this write's own file. While its removal fails the staging
			// directory cannot go either - it is not empty - and this call is the only thing that
			// knows either name. Nothing else can find them: the leftover sweeper at
			// jsonFileRecovery.ts:13-18 recognises a .tmp lying beside the target whose name
			// starts with that target's own new_ or bak_ prefix, not a per-write staging
			// directory beside it. So a removal that fails for anything other than the file
			// already being gone is named, with the reason the removal gave, the way the
			// superseded backup copy above is named. Reporting, not recovery: the attempts are
			// not widened, the removal stays best-effort, and the error the caller receives
			// stays the error this write earned. A caller that supplied its own staging name
			// keeps that name, so the finding - nobody else can find the abandoned file - does
			// not reach that case and no report is added for it.
			let leftoverTempCleanupError: unknown = null
			try {
				await fs.unlink(tempPath)
			} catch (cleanupError: unknown) {
				if (getErrorCode(cleanupError) !== "ENOENT") {
					leftoverTempCleanupError = cleanupError
				}
			}
			if (stagingDir !== null && leftoverTempCleanupError !== null) {
				console.error(
					`safeWriteText left the staged temporary file at ${tempPath} after the write failed; removing it failed:`,
					leftoverTempCleanupError instanceof Error
						? leftoverTempCleanupError.message
						: String(leftoverTempCleanupError),
				)
			}
		}

		// A failed self-staged write must not leave its staging directory behind.
		// Only the directory this write created, and only after its temp file is
		// gone, so the directory is empty and the removal stays best-effort.
		if (stagingDir) {
			await fs.rmdir(stagingDir).catch(() => {})
		}

		if (daclDumpPath !== null) {
			await fs.unlink(daclDumpPath).catch(() => {})
		}

		throw originalError
	}
}
