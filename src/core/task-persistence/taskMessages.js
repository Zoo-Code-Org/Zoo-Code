import * as path from "path";
import { safeWriteJson } from "../../utils/safeWriteJson";
import { GlobalFileNames } from "../../shared/globalFileNames";
import { getTaskDirectoryPath } from "../../utils/storage";
import { ensureMessageIdentifiers, mergeClineMessageSnapshots } from "./mergeMessageSnapshots";
import { formatErrorDetail, getErrorCode, readFileWithMissingRetry } from "./readFileWithMissingRetry";
import { tracePersistenceEvent } from "./persistenceTrace";
const uiMessagesTraceStages = {
    recover: "ui-messages-recovery",
    "write-start": "ui-messages-write-start",
    "backup-rename": "ui-messages-backup-rename",
    "replacement-rename": "ui-messages-replacement-rename",
    "write-complete": "ui-messages-write-complete",
};
export class TaskMessagesReadError extends Error {
    kind;
    originalError;
    constructor(kind, message, originalError) {
        super(message);
        this.kind = kind;
        this.originalError = originalError;
        this.name = "TaskMessagesReadError";
    }
}
export async function readTaskMessages({ taskId, globalStoragePath, }) {
    const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId);
    const filePath = path.join(taskDir, GlobalFileNames.uiMessages);
    let fileContent;
    try {
        fileContent = await readFileWithMissingRetry(filePath);
    }
    catch (error) {
        const kind = getErrorCode(error) === "ENOENT" ? "not_found" : "io_error";
        throw new TaskMessagesReadError(kind, `Failed to read task messages for ${taskId} at ${filePath}${formatErrorDetail(error)}`, error);
    }
    let parsedData;
    try {
        parsedData = JSON.parse(fileContent);
    }
    catch (error) {
        throw new TaskMessagesReadError("invalid", `Failed to parse task messages for ${taskId} at ${filePath}${formatErrorDetail(error)}`, error);
    }
    if (!Array.isArray(parsedData)) {
        throw new TaskMessagesReadError("invalid", `Task messages for ${taskId} at ${filePath} must be an array, got ${typeof parsedData}`);
    }
    return parsedData;
}
export async function saveTaskMessages({ messages, taskId, globalStoragePath, merge = false, }) {
    ensureMessageIdentifiers(messages);
    const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId);
    const filePath = path.join(taskDir, GlobalFileNames.uiMessages);
    let savedMessages = messages;
    await safeWriteJson(filePath, messages, {
        ...(merge && {
            merge: (existing, incoming) => {
                savedMessages = mergeClineMessageSnapshots(existing, incoming);
                return savedMessages;
            },
        }),
        // Trace the replacement-protocol stages with the task ID so restart
        // logs can order UI-message writer activity across processes.
        trace: (event) => tracePersistenceEvent(uiMessagesTraceStages[event.stage], {
            taskId,
            filePath,
            detail: event.detail,
        }),
    });
    return savedMessages;
}
//# sourceMappingURL=taskMessages.js.map