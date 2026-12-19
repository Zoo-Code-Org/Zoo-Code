import path from "path";
/** Windows UNC roots have exactly two leading separators and nonempty server/share names. */
export const WINDOWS_UNC_PREFIX = /^\/\/([^/]+)\/+([^/]+)/;
/** A bare drive designator is drive-relative and cannot anchor an absolute path. */
export const WINDOWS_DRIVE_PREFIX = /^([a-zA-Z]):(?=\/)/;
/** Share platform path handling and verified workspace-root equivalence within one match. */
export class WorkspacePaths {
    isWindows;
    workspacePath;
    workspaceVolume;
    matcherVolume;
    canResolveRelativePaths;
    workspaceRoot;
    canonicalWorkspaceRoot;
    constructor({ cwd, canonicalCwd, isWindows }) {
        this.isWindows = isWindows;
        this.workspacePath = this.normalizeSeparators(cwd ?? "");
        this.workspaceVolume = this.getWorkspaceVolume();
        this.matcherVolume = this.toMatcherAbsolutePath("/", this.workspaceVolume).replace(/\/$/, "");
        this.canResolveRelativePaths = !!cwd && !this.isDriveRelativePath(this.workspacePath);
        this.workspaceRoot = this.normalizeAbsoluteRoot(cwd);
        this.canonicalWorkspaceRoot = this.normalizeAbsoluteRoot(canonicalCwd);
    }
    getWorkspaceVolume() {
        if (!this.isWindows)
            return "";
        const uncRoot = WINDOWS_UNC_PREFIX.exec(this.workspacePath);
        if (uncRoot)
            return `/UNC/${uncRoot[1]}/${uncRoot[2]}`;
        const driveRoot = WINDOWS_DRIVE_PREFIX.exec(this.workspacePath);
        if (driveRoot)
            return `/${driveRoot[1]}`;
        return "";
    }
    /** Off Windows, backslashes remain literal filename characters. */
    normalizeSeparators(value) {
        return this.isWindows ? value.replace(/\\/g, "/") : value;
    }
    /** Device/extended namespaces need different path semantics than ordinary drives and UNC shares. */
    isWindowsNamespacePath(value) {
        return this.isWindows && /^\/\/[?.]\//.test(this.normalizeSeparators(value ?? ""));
    }
    /** Classify a path after normalizeSeparators has applied the platform's separator rules. */
    isAbsolutePath(value) {
        return value.startsWith("/") || (this.isWindows && WINDOWS_DRIVE_PREFIX.test(value));
    }
    /** A slash-normalized drive-relative path depends on per-drive state, not the task workspace. */
    isDriveRelativePath(value) {
        return this.isWindows && /^[a-zA-Z]:(?!\/)/.test(value);
    }
    /** Convert a slash-normalized absolute path into the matcher's platform namespace. */
    toMatcherAbsolutePath(absolutePath, workspaceVolume = this.workspaceVolume) {
        if (!this.isWindows)
            return absolutePath;
        // Keep UNC paths independent of the current drive and distinct from drive letters.
        const unc = WINDOWS_UNC_PREFIX.exec(absolutePath);
        if (unc)
            return `/UNC/${unc[1]}/${unc[2]}${absolutePath.slice(unc[0].length)}`;
        const drive = WINDOWS_DRIVE_PREFIX.exec(absolutePath);
        if (drive)
            return `/${drive[1]}${absolutePath.slice(drive[0].length)}`;
        // Rooted paths belong to the workspace drive/share. Without a known volume,
        // keep them separate so /UNC/... cannot impersonate a share.
        return `${workspaceVolume || "/ROOT"}${absolutePath.replace(/^\/+/, "/")}`;
    }
    /** Keep both verified root spellings, never resolve an individual file alias. */
    equivalentPaths(value) {
        const hasVerifiedWorkspaceRoots = this.workspaceRoot !== undefined && this.canonicalWorkspaceRoot !== undefined;
        if (!hasVerifiedWorkspaceRoots)
            return [value];
        const canonicalPath = this.replaceWorkspaceRootPrefix(value, this.workspaceRoot, this.canonicalWorkspaceRoot);
        if (canonicalPath !== value)
            return [value, canonicalPath];
        const workspacePath = this.replaceWorkspaceRootPrefix(value, this.canonicalWorkspaceRoot, this.workspaceRoot);
        if (workspacePath !== value)
            return [value, workspacePath];
        return [value];
    }
    replaceWorkspaceRootPrefix(value, root, replacementRoot) {
        const hasRootBoundary = value.length === root.length || value[root.length] === "/";
        const isWithinRoot = hasRootBoundary && this.pathsEqual(value.slice(0, root.length), root);
        if (!isWithinRoot)
            return value;
        return `${replacementRoot}${value.slice(root.length)}`;
    }
    pathsEqual(left, right) {
        if (!this.isWindows)
            return left === right;
        // Match ignore's case rules without expanding Unicode or corrupting prefix offsets.
        if (left.length !== right.length)
            return false;
        const literalRight = right.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`^${literalRight}$`, "i").test(left);
    }
    normalizeAbsoluteRoot(root) {
        if (!this.isWindows) {
            if (!root?.startsWith("/"))
                return undefined;
            return path.posix.resolve(this.toMatcherAbsolutePath(root)).replace(/\/$/, "");
        }
        const normalized = this.normalizeSeparators(root ?? "");
        const drive = WINDOWS_DRIVE_PREFIX.exec(normalized);
        const isAbsoluteRoot = normalized.startsWith("/") || drive !== null;
        if (!isAbsoluteRoot)
            return undefined;
        // Resolve parents while drives and UNC shares are still filesystem roots.
        // The root's own namespace must not inherit the workspace volume.
        const absolutePath = this.normalizeSeparators(path.win32.normalize(normalized));
        return this.toMatcherAbsolutePath(absolutePath, "").replace(/\/$/, "");
    }
}
//# sourceMappingURL=WorkspacePaths.js.map