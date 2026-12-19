import { getErrorCode } from "../../utils/errorCode";
export { getErrorCode } from "../../utils/errorCode";
import * as fs from "fs/promises";
import { recoverMissingJsonFile } from "../../utils/jsonFileRecovery";
// safeWriteJson commits a replacement with a single atomic rename. Only the
// Windows EPERM fallback replaces a file in two renames (target to backup,
// new file to target), because a single rename over an open file fails with
// EPERM on Windows. A reader can see ENOENT between those two renames, so
// retry once, then recover under the writer's lock if a process crash left
// recoverable backups. Recovery may retry lock acquisition for up to 35 seconds.
const READ_RETRY_MIN_MS = 1;
const READ_RETRY_MAX_MS = 10;
const READ_RETRY_RANGE_MS = READ_RETRY_MAX_MS - READ_RETRY_MIN_MS + 1;
/**
 * Formats the actionable detail of an underlying error for inclusion in
 * wrapping error messages: the filesystem error code when present (e.g.
 * ENOENT vs EACCES), otherwise the error name and message (e.g. SyntaxError
 * for a torn/half-written JSON file). Keeps wrappers such as
 * TaskMessagesReadError diagnosable without logging the full cause chain.
 */
export function formatErrorDetail(error) {
    const code = getErrorCode(error);
    if (code) {
        return ` (code: ${code})`;
    }
    if (error instanceof Error) {
        return ` (${error.name}: ${error.message})`;
    }
    return ` (${String(error)})`;
}
export async function readFileWithMissingRetry(filePath) {
    try {
        return await fs.readFile(filePath, "utf8");
    }
    catch (error) {
        if (getErrorCode(error) !== "ENOENT") {
            throw error;
        }
        const retryDelay = READ_RETRY_MIN_MS + Math.floor(Math.random() * READ_RETRY_RANGE_MS);
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
        try {
            return await fs.readFile(filePath, "utf8");
        }
        catch (retryError) {
            if (getErrorCode(retryError) !== "ENOENT")
                throw retryError;
            if (!(await recoverMissingJsonFile(filePath)))
                throw retryError;
            return fs.readFile(filePath, "utf8");
        }
    }
}
//# sourceMappingURL=readFileWithMissingRetry.js.map