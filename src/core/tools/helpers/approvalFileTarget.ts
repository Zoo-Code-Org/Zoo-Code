import path from "path"

import type { ApprovalFileTarget } from "../../../shared/tools"
import { isPathOutsideWorkspace } from "../../../utils/pathUtils"

/**
 * Resolve the file a tool will access into the target auto-approval checks.
 *
 * Tools must access the returned `absolutePath`, so that the permission check
 * and the filesystem operation agree on the file.
 */
export function resolveApprovalFileTarget(cwd: string, relPath: string): ApprovalFileTarget {
	const absolutePath = path.resolve(cwd, relPath)

	return { absolutePath, isOutsideWorkspace: isPathOutsideWorkspace(absolutePath) }
}

/** The file extensions `generate_image` leaves a path as it is. */
export const IMAGE_EXTENSION_PATTERN = /\.(png|jpg|jpeg)$/i

/**
 * Every file `generate_image` may write for a requested path.
 *
 * The provider picks the format after the approval, and the tool appends the
 * extension to a path without one (`GenerateImageTool`, where a JPEG is
 * written as `.jpg`). The approval therefore has to gate every suffixed
 * candidate: a link at `preview.png` must not ride an approval that resolved
 * `preview` alone.
 */
export function imageWriteTargets(cwd: string, relPath: string): ApprovalFileTarget[] {
	const candidates = IMAGE_EXTENSION_PATTERN.test(relPath) ? [relPath] : [relPath, `${relPath}.png`, `${relPath}.jpg`]

	return candidates.map((candidate) => resolveApprovalFileTarget(cwd, candidate))
}
