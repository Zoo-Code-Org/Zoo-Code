import * as fs from "fs/promises"
import * as fsSync from "fs"
import * as path from "path"
import { execFile } from "child_process"

export interface SafeWriteTextOptions {
	/**
	 * When true, keep the old-file semantics without ever removing the target: the
	 * previous content is copied to a hidden backup path and flushed before the
	 * commit rename, the commit rename atomically replaces the target, and on success
	 * the backup copy is deleted. A failure before the commit leaves the target
	 * untouched (there is nothing to roll back) and removes the backup copy. When
	 * false (default) the atomic rename simply replaces the target.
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
	 * Sink for non-fatal safety notices. Leftover cleanup failures (a backup copy, a partial DACL
	 * dump, or a kept DACL dump from a failed post-commit restore) arrive here alongside the
	 * structured `leftoverPaths` field. On Windows, DACL capture, ACL restriction, and restore
	 * failures fail closed by throwing. Defaults to console.warn.
	 */
	onWarning?: (message: string) => void

	/**
	 * Pre-written temp path to use for the commit phase.  When provided,
	 * safeWriteText skips creating its own staging file and uses this path
	 * instead (it still fsyncs before rename).  Useful when a caller has
	 * already written data to a temp file via a custom stream.
	 */
	tempPath?: string
}

/**
 * A caller-supplied staging path that is not a file this write may publish: it
 * sits outside the target's directory (so the commit rename would cross
 * filesystems) or is not a regular file. Rejecting it before any write keeps the
 * target from being replaced by whatever the path points at.
 */
export class StagingPathError extends Error {
	readonly stagingPath: string

	constructor(message: string, stagingPath: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause })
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

	constructor(targetPath: string, cause: unknown, message?: string) {
		super(
			message ??
				"The rename committed but the parent directory could not be fsynced -- the content is at the target path reported on this error, and the directory entry may not be durable.",
			{ cause },
		)
		this.name = "PostCommitDurabilityError"
		this.targetPath = targetPath
	}
}

/** The outcome of a publish: paths this call left on disk that it could not remove. */
export interface SafeWriteTextResult {
	/**
	 * Every leftover this write could not clean up (a backup copy whose unlink kept failing, a DACL
	 * dump, a staging directory). A warning tells a human about them; this is what the caller has to
	 * act on - a retry, a startup sweep, or a message that names the path.
	 */
	leftoverPaths: string[]
}

/**
 * The residue a publish could not remove. A resolved write reports it in `SafeWriteTextResult`; a
 * rejected write cannot, because the throw discards that result, so the same two lists travel on the
 * error the caller catches instead. Without them a failed publish would leave a file on disk with no
 * reference to it anywhere the caller can reach.
 */
export interface PublishResidue {
	/** Paths this write left on disk that its own cleanup could not remove. */
	leftoverPaths: string[]
	/** The failure that kept each path on disk, in the same order as `leftoverPaths`. */
	cleanupErrors: unknown[]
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

function _orphanedBackupMessage(targetPath: string, backupPath: string, cause: unknown, cleanupError: unknown): string {
	const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
	return (
		`safeWriteText: could not create the backup of ${targetPath} (${reason(cause)}), and the ` +
		`partial copy at ${backupPath} could not be removed (${reason(cleanupError)}). The copy is ` +
		`still on disk and must be deleted.`
	)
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

function _fsyncFile(fd: number): void {
	fsSync.fsyncSync(fd)
}

/** Apply a restrictive owner-only ACL to *targetPath* on Windows.
 * Returns null on success, otherwise the icacls error. Never throws. */
async function _restrictAclWindows(targetPath: string, execFileRunner?: typeof execFile): Promise<unknown | null> {
	const runner = execFileRunner ?? execFile
	try {
		await new Promise<void>((resolve, reject) => {
			runner(
				"icacls",
				[targetPath, "/inheritance:r", "/grant:r", "*S-1-3-4:(F)"],
				{ windowsHide: true },
				(err) => (err ? reject(err) : resolve()),
			)
		})
		return null
	} catch (error: unknown) {
		return error
	}
}

/** Save the DACL of *srcPath* to a dump file on Windows.
 * Returns null when the dump was written successfully, otherwise the icacls error.
 * Never throws. */
async function _saveDaclWindows(
	srcPath: string,
	dumpPath: string,
	execFileRunner?: typeof execFile,
): Promise<unknown | null> {
	const runner = execFileRunner ?? execFile
	try {
		await new Promise<void>((resolve, reject) => {
			runner("icacls", [srcPath, "/save", dumpPath, "/T"], { windowsHide: true }, (err) =>
				err ? reject(err) : resolve(),
			)
		})
		return null
	} catch (error: unknown) {
		return error
	}
}

/** Restore a DACL dump onto *dirPath* on Windows.
 * Returns null on success, otherwise the icacls error. */
async function _restoreDaclWindows(
	dirPath: string,
	dumpPath: string,
	execFileRunner?: typeof execFile,
): Promise<unknown | null> {
	const runner = execFileRunner ?? execFile
	try {
		await new Promise<void>((resolve, reject) => {
			runner("icacls", [dirPath, "/restore", dumpPath], { windowsHide: true }, (err) =>
				err ? reject(err) : resolve(),
			)
		})
		return null
	} catch (error: unknown) {
		return error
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
		if (errorCode(error) !== "ENOENT") throw error
		// ENOENT also covers a dangling symlink, which must never be written through.
		// Only a lstat that also reports the path as absent may fall back to the
		// given path; a real lstat failure (EACCES, EIO) says nothing about whether
		// the path is a link, so falling back would write through a link we were
		// simply not allowed to inspect.
		const linkStat = await fs.lstat(absoluteFilePath).catch((lstatError: unknown) => {
			if (errorCode(lstatError) === "ENOENT") return undefined
			throw lstatError
		})
		if (linkStat?.isSymbolicLink()) throw error
		return absoluteFilePath
	})
}
/**
 * Distinguish "the target does not exist" from a real I/O failure (EACCES,
 * EIO, ...). The mode-preservation path may only fall back to the fresh-file
 * default on ENOENT; any other failure is propagated, otherwise a restrictive
 * target (0o600) would be published with the default 0o644 through the rename.
 */
function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error
		? String((error as { code: unknown }).code)
		: undefined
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
	const canonicalDir = await fs.realpath(dirPath).catch(() => dirPath)
	return path.join(canonicalDir, path.basename(absoluteFilePath))
}

/**
 * Lock key for a publish target: the symlink referent when the path is an
 * existing symlink, the path itself otherwise. Unlike resolvePublishTarget this
 * tolerates a dangling link, because the lock key has to be computable while a
 * peer writer is mid-commit (a publish renames the staged file onto the referent,
 * and backup mode keeps a copy beside it).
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
 * Remove one residue path this write created, retrying once: Windows reports EPERM for a path whose
 * handle has not been released yet, so a single failure is not evidence that the path is stuck.
 * ENOENT counts as removed - the goal is that the path is gone, not that this call performed the
 * removal. `remove` is the filesystem call for this residue kind (`fs.unlink` for a file, `fs.rmdir`
 * for a directory), so every residue this operation owns is removed under one set of rules rather
 * than one per kind. Returns the error that kept the path on disk, or null when it is gone.
 */
async function _removeResidue(residuePath: string, remove: (residuePath: string) => Promise<void>): Promise<unknown> {
	let lastError: unknown = null
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			await remove(residuePath)
			return null
		} catch (error: unknown) {
			if (errorCode(error) === "ENOENT") {
				return null
			}
			lastError = error
		}
	}
	return lastError
}

/**
 * Attach the residue of a failed publish to the error being thrown, preserving that error: the
 * caller's `instanceof` checks, its message and its cause all stay exactly as they were, and the
 * residue is extra information on top. A publish that cleaned everything up attaches nothing, so a
 * caller never has to tell an empty list apart from no residue at all. A thrown value that is not an
 * object cannot carry the lists, and replacing it with one that could would change the error the
 * caller catches, so it is returned as it came.
 */
function _attachResidue(error: unknown, residue: PublishResidue): unknown {
	if (residue.leftoverPaths.length === 0 || typeof error !== "object" || error === null) {
		return error
	}
	const carrier = error as PublishResidue
	carrier.leftoverPaths = residue.leftoverPaths
	carrier.cleanupErrors = residue.cleanupErrors
	return error
}

export async function safeWriteText(
	filePath: string,
	content: string | Uint8Array,
	options?: SafeWriteTextOptions,
): Promise<SafeWriteTextResult> {
	const absoluteFilePath = path.resolve(filePath)
	// Every leftover is recorded here as it is discovered, so a caller gets a structured result
	// instead of having to parse warnings to learn that content is still on disk. A rejection cannot
	// carry that result, so the same two lists are attached to the error it throws instead.
	const leftoverPaths: string[] = []
	const cleanupErrors: unknown[] = []

	/**
	 * Remove one residue path this write created and record it when it is still there. Every residue
	 * this operation owns - staged file, staging directory, DACL dump, backup copy - is removed
	 * through here, so a path that survives is reported the same way whichever step left it behind.
	 */
	const cleanResidue = async (
		residuePath: string,
		remove: (residuePath: string) => Promise<void>,
	): Promise<unknown> => {
		const cleanupError = await _removeResidue(residuePath, remove)
		if (cleanupError !== null) {
			leftoverPaths.push(residuePath)
			cleanupErrors.push(cleanupError)
		}
		return cleanupError
	}

	// Warning delivery must never abort the write: the notices below describe a
	// committed-but-imperfect publish, and a caller whose callback throws (a UI sink, a logger that
	// is mid-restart) must not turn that into a failed save. Declared above the try whose failure
	// handler reports a leftover backup copy, so both sides can reach it.
	const warn = (message: string) => {
		const report = (label: string, error: unknown) => {
			console.warn(
				`safeWriteText: onWarning callback ${label}: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
		try {
			const sink = options?.onWarning ?? ((m: string) => console.warn(m))
			const result: unknown = sink(message)
			// A sink may be async - TypeScript accepts a value-returning callback where
			// a void one is expected. Awaiting it would let warning delivery delay a
			// write that has already committed (and hang it if the sink never settles),
			// while leaving the promise unhandled turns a rejection into an unhandled
			// rejection, which under Node's default mode can end the process after a
			// successful write. Attach a handler without awaiting.
			if (result instanceof Promise) {
				result.catch((error: unknown) => report("rejected", error))
			}
		} catch (error: unknown) {
			report("failed", error)
		}
	}

	// Resolve the symlink referent (see resolvePublishTarget).
	const targetPath = await resolvePublishTarget(absoluteFilePath)
	const dirPath = path.dirname(targetPath)

	// Ensure parent directory exists (mirrors safeWriteJson behaviour).
	await fs.mkdir(dirPath, { recursive: true })
	await fs.access(dirPath)

	// Create the staging directory only when we generate the temp file there;
	// callers supplying their own tempPath (e.g. safeWriteJson) must not be left
	// with an empty .file-safety-staging directory behind. Track the directory this
	// write created so its cleanup removes its own directory, not a shared one.
	let stagingDir: string | null = null
	let tempPath: string
	let committed = false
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
		if (path.dirname(supplied) !== path.resolve(dirPath)) {
			throw new StagingPathError(
				`Staging file must sit in the target's directory (${dirPath}), got ${supplied}`,
				supplied,
			)
		}
		// BigInt stats: on NTFS/ReFS the file identity can exceed Number.MAX_SAFE_INTEGER, and
		// a rounded number makes two different files look identical (rejecting a valid staging
		// file) or hides a real alias.
		const stagingStat = await fs.lstat(supplied, { bigint: true })
		if (stagingStat.isSymbolicLink() || !stagingStat.isFile()) {
			throw new StagingPathError(
				`Staging file must be a regular file, not ${stagingStat.isSymbolicLink() ? "a symlink" : "another file type"}`,
				supplied,
			)
		}
		// A staging path that is the target would be unlinked by the failure handler
		// while it still holds the only copy of the content, so a failed write would
		// delete the file it was meant to protect. Compare identities, not spellings:
		// an alias of the target is the same hazard.
		// Only a missing target may be skipped: an EACCES/ELOOP/ENOTDIR here means the
		// identity comparison could not be made, and treating that as "no target" would let a
		// staging alias reach the commit and let cleanup delete the file it was meant to
		// protect.
		const targetStat = await fs.lstat(targetPath, { bigint: true }).catch((error: unknown) => {
			if (errorCode(error) !== "ENOENT") {
				throw new StagingPathError("Staging file could not be compared with the target", supplied, error)
			}
			return null
		})
		if (
			targetStat &&
			typeof stagingStat.ino === "bigint" &&
			typeof targetStat.ino === "bigint" &&
			stagingStat.ino === targetStat.ino &&
			stagingStat.dev === targetStat.dev
		) {
			throw new StagingPathError("Staging file must not be the target itself", supplied)
		}
		// The caller's own path is used as given; only the check is canonical.
		tempPath = options.tempPath
	} else {
		stagingDir = _stagingDir(dirPath)
		tempPath = _tempName(stagingDir, "safeWriteText")
	}

	const platform = options?.platform ?? process.platform
	let backupPath: string | null = null
	let releaseBackupOnSuccess = false
	// Non-null only when the win32 step-2 block saved a successful DACL dump:
	// it gates the step-5 restore and is tracked for the cleanup unlinks.
	let daclDumpPath: string | null = null
	try {
		// Restrict the per-write staging directory before any staged file exists inside it.
		if (stagingDir !== null && platform === "win32") {
			const restrictDirError = await _restrictAclWindows(stagingDir, options?.execFileRunner)
			if (restrictDirError !== null) {
				throw new Error(
					`safeWriteText: could not restrict the ACL on staging directory ${stagingDir} (${errorCode(restrictDirError) ?? "no error code"}); ` +
						`refusing to publish.`,
					{ cause: restrictDirError },
				)
			}
		}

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
				if (errorCode(error) !== "ENOENT") throw error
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
				if (platform === "win32") {
					const restrictFileError = await _restrictAclWindows(tempPath, options?.execFileRunner)
					if (restrictFileError !== null) {
						throw new Error(
							`safeWriteText: could not restrict the ACL on staging file ${tempPath} (${errorCode(restrictFileError) ?? "no error code"}); ` +
								`refusing to publish.`,
							{ cause: restrictFileError },
						)
					}
				}
				// Loop until every byte is written: writeSync can report a short
				// (partial) write, and publishing a truncated staging file would
				// commit corrupt content.
				let offset = 0
				while (offset < buffer.length) {
					offset += fsSync.writeSync(fd, buffer, offset, buffer.length - offset)
				}
				_fsyncFile(fd)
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
				if (errorCode(error) !== "ENOENT") throw error
				// target does not exist yet - keep the temp's default mode
			}
			const fd = fsSync.openSync(tempPath, "r+")
			try {
				if (targetMode !== null) {
					fsSync.fchmodSync(fd, targetMode)
				}
				_fsyncFile(fd)
			} finally {
				fsSync.closeSync(fd)
			}
		}

		// -- Step 2 (win32): save DACL BEFORE the backup copy -----------
		if (platform === "win32") {
			let accessError: unknown = null
			try {
				await fs.access(targetPath) // target exists?
			} catch (error: unknown) {
				accessError = error
			}
			if (accessError === null) {
				const dumpPath = _tempName(dirPath, "safeWriteText.acl")
				const saveDaclError = await _saveDaclWindows(targetPath, dumpPath, options?.execFileRunner)
				if (saveDaclError === null) {
					// Only a successfully saved dump may be restored onto the
					// committed file (step 5).
					daclDumpPath = dumpPath
				} else {
					// A failed icacls may have left a partial dump behind; remove it now so no partial
					// dump survives and no later step can restore from it.
					const stuckDump = await cleanResidue(dumpPath, fs.unlink)
					if (stuckDump !== null) {
						// A partial dump is a file whose contents describe access rights, so a dump this write
						// could not remove is named here as well as recorded in the residue lists.
						warn(
							`safeWriteText: the partial DACL dump could not be removed from ${dumpPath} (${errorCode(stuckDump) ?? "no error code"}).`,
						)
					}
					throw new Error(
						`safeWriteText: could not save the DACL of ${targetPath} (${errorCode(saveDaclError) ?? "no error code"}); ` +
							`refusing to publish because the target access rights cannot be preserved.`,
						{ cause: saveDaclError },
					)
				}
			} else if (errorCode(accessError) !== "ENOENT") {
				// Not "absent": the target is there but its access rights could not be read (EACCES, ...).
				// Fail closed so a restrictive target is never published with inherited parent permissions.
				throw new Error(
					`safeWriteText: could not read the access rights of ${targetPath} (${errorCode(accessError) ?? "no error code"}); ` +
						`refusing to publish because the target access rights cannot be preserved.`,
					{ cause: accessError },
				)
			}
		}
		try {
			// -- Step 3 (backup:true): durable copy target -> backup ----
			if (options?.backup) {
				try {
					await fs.access(targetPath)
					const candidateBackupPath = _tempName(dirPath, "safeWriteText.bak")
					let ownsBackup = false
					// Copy, never move. Renaming the target away leaves the canonical path absent for
					// the whole commit window: readers see a missing file. A copy keeps the target
					// present, so the step 4 rename is the only change to the canonical path. The
					// copy is flushed so the retained content survives a crash.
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
						const seedFd = fsSync.openSync(candidateBackupPath, "wx", 0o600)
						backupPath = candidateBackupPath
						ownsBackup = true
						// Single close, no retry: on POSIX close(2) can release the descriptor before it
						// reports an error (and leaves its state unspecified after EINTR), so a second
						// close could release a descriptor some other operation has meanwhile reused.
						// The failure propagates; backupPath is already recorded, so the cleanup below
						// removes the seeded file instead of leaving it beside the target.
						fsSync.closeSync(seedFd)
						if (platform === "win32") {
							const restrictBackupError = await _restrictAclWindows(backupPath, options?.execFileRunner)
							if (restrictBackupError !== null) {
								throw new Error(
									`safeWriteText: could not restrict the ACL on backup file ${backupPath} (${errorCode(restrictBackupError) ?? "no error code"}); ` +
										`refusing to publish.`,
									{ cause: restrictBackupError },
								)
							}
						}
						await fs.copyFile(targetPath, backupPath)
						await fs.chmod(backupPath, 0o600)
						// "r+" not "r": fsync on a read-only handle is EPERM on Windows, and the same
						// flag the staged temp file uses above.
						const backupFd = fsSync.openSync(backupPath, "r+")
						try {
							_fsyncFile(backupFd)
						} finally {
							fsSync.closeSync(backupFd)
						}
					} catch (backupError: unknown) {
						if (!ownsBackup) {
							// openSync(..., "wx") failed (for example EEXIST): this write does not own
							// candidateBackupPath, so it must not delete a pre-existing file.
							throw backupError
						}
						// A partial backup must not outlive this attempt: it is not a complete copy
						// of anything, and once the write fails nothing else removes it. The unlink is
						// retried once (Windows reports EPERM for a file whose handle has not been
						// released yet); if it still fails the path is carried on the thrown error
						// instead of being dropped where no caller can act on it.
						const orphanPath = backupPath!
						// Same rule as every other residue: one retry, ENOENT counts as removed, and a copy
						// that stays is recorded so the error thrown below carries it too.
						const backupCleanupError = await cleanResidue(orphanPath, fs.unlink)
						backupPath = null
						if (backupCleanupError !== null) {
							throw new OrphanedBackupError(orphanPath, targetPath, backupError, backupCleanupError)
						}
						throw backupError
					}
					releaseBackupOnSuccess = true
				} catch (err: unknown) {
					if (errorCode(err) !== "ENOENT") throw err
				}
			}

			// -- Step 4: atomic rename temp -> target ---------------------
			await fs.rename(tempPath, targetPath)
			committed = true

			// -- Step 4b (POSIX): fsync the parent directory so the directory entry
			// changed by the commit rename is durable, not just the file content.
			if (platform !== "win32") {
				try {
					const dirFd = fsSync.openSync(dirPath, "r")
					try {
						_fsyncFile(dirFd)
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

			// -- Step 5 (win32): restore DACL AFTER commit rename ---------
			// daclDumpPath is non-null only when the win32 step-2 block saved a
			// successful dump, so this gate is closed on every other platform
			// and on every failed save.
			if (daclDumpPath !== null) {
				const restoredDir = path.dirname(targetPath)
				const restoreDaclError = await _restoreDaclWindows(restoredDir, daclDumpPath, options?.execFileRunner)
				if (restoreDaclError !== null) {
					// The content is committed, but the published file does not hold the saved DACL.
					// Keep the dump so an operator can run `icacls /restore` by hand, record it in
					// leftoverPaths, warn the caller, and fail closed with PostCommitDurabilityError.
					const keptDumpPath = daclDumpPath
					daclDumpPath = null
					leftoverPaths.push(keptDumpPath)
					cleanupErrors.push(restoreDaclError)
					warn(
						`safeWriteText: committed ${targetPath} but could not restore its saved access rights ` +
							`(${errorCode(restoreDaclError) ?? "no error code"}); the DACL dump is kept at ${keptDumpPath} ` +
							`so it can be restored manually.`,
					)
					throw new PostCommitDurabilityError(
						targetPath,
						restoreDaclError,
						`The rename committed but the saved Windows DACL could not be restored onto ${targetPath} (${errorCode(restoreDaclError) ?? "no error code"}); the DACL dump is kept at ${keptDumpPath} so it can be restored manually.`,
					)
				}
			}

			// -- Step 6 (backup:true): delete backup on success -----------
			if (releaseBackupOnSuccess && backupPath) {
				// The backup is a full copy of the previous content sitting next to the published file.
				// A failed unlink goes through the shared residue path, which retries once (Windows
				// commonly reports EPERM while another handle is still being released) and records a path
				// that stays. The publish itself succeeded, so this is a leftover to clean up rather than
				// a failed save: the path reaches the human through onWarning and the caller through the
				// structured result, because a full copy of the previous content is still beside the target.
				const cleanupError = await cleanResidue(backupPath, fs.unlink)
				if (cleanupError !== null) {
					warn(
						`safeWriteText: committed ${targetPath} but could not remove its backup copy at ${backupPath} (${
							errorCode(cleanupError) ?? "unknown error"
						}); the copy of the previous content is still on disk and needs to be removed.`,
					)
				}
			}
		} finally {
			// Unlink the DACL dump on every exit from this span, success or failure, and record one that
			// stays. This is the dump's only owner once a save succeeded, so what is recorded here is
			// what the caller receives on either exit: a resolved write returns the list, and a rejected
			// one carries the same list on its error instead of dropping it with the discarded result.
			if (daclDumpPath !== null) {
				await cleanResidue(daclDumpPath, fs.unlink)
			}
		}

		// tempPath is now the committed file; no cleanup needed.

		// Remove the now-empty staging directory through the same cleanup path as every other residue.
		// Self-staged writes only, and only this write's own directory: a per-write directory cannot be
		// the one another concurrent write is still using. A failure must not un-commit a published
		// file, but a directory this write created and could not remove is residue the caller is told
		// about rather than a failure that disappears.
		if (stagingDir !== null) {
			await cleanResidue(stagingDir, fs.rmdir)
		}

		// The result is reported only after this call's own residue has been dealt with: a caller
		// that receives an empty list knows there is nothing left for it to sweep.
		return { leftoverPaths }
	} catch (originalError: unknown) {
		// The backup is a copy, never a restore source: whether the failure happened before
		// or after the commit rename, the copy is removed below so no stale duplicate of the
		// previous content survives next to the target.
		if (backupPath && releaseBackupOnSuccess) {
			// Nothing to restore: the backup is a copy, so the target still holds whatever
			// the commit left there - before the commit that is the pre-write content, and
			// after it the published content. Either way the copy has served its purpose
			// and must not be left beside the target where no caller can find it.
			const stuckBackup = await cleanResidue(backupPath, fs.unlink)
			if (stuckBackup !== null) {
				// The original error is what the caller needs, so the leftover cannot be thrown, and a
				// throw means the structured result never reaches the caller either: the path is
				// reported with its location through onWarning, and attached to the error below, so
				// neither the human nor the caller has to parse a message to find it.
				warn(
					`safeWriteText: the write failed and its backup copy could not be removed from ${backupPath} (${
						errorCode(stuckBackup) ?? "unknown error"
					}); a full copy of the previous content is still on disk and needs to be removed.`,
				)
			}
			backupPath = null
		}

		// The staged file and this write's own staging directory go through the same cleanup path as
		// every other residue, so a failure at either is recorded and reported on the error below
		// instead of being swallowed here: a caller that catches a throw has no result to read.
		// Once the rename committed, tempPath names a path this write no longer owns: a caller
		// reusing a fixed temp name (safeWriteJson) may have already staged a NEW file there, and
		// unlinking by name would delete that writer's file.
		if (!committed) {
			await cleanResidue(tempPath, fs.unlink)
		}

		// A failed self-staged write must not leave its staging directory behind.
		// Only the directory this write created, and only after its temp file is
		// gone, so the directory is empty and the removal stays best-effort.
		if (stagingDir !== null) {
			await cleanResidue(stagingDir, fs.rmdir)
		}

		// The DACL dump is not removed here. It is non-null only once step 2 saved a dump, and every
		// path from that point enters the try whose finally owns the dump, so by the time this handler
		// runs the dump has already been removed or recorded. Removing it again here would compensate
		// for a resource this span no longer owns and would report a surviving dump twice.
		throw _attachResidue(originalError, { leftoverPaths, cleanupErrors })
	}
}
