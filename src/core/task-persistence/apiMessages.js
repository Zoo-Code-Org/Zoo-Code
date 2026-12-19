import * as path from "path";
import * as fs from "fs/promises";
import { safeWriteJson } from "../../utils/safeWriteJson";
import { GlobalFileNames } from "../../shared/globalFileNames";
import { getTaskDirectoryPath } from "../../utils/storage";
import { ensureMessageIdentifiers, mergeApiMessageSnapshots } from "./mergeMessageSnapshots";
import { getErrorCode, readFileWithMissingRetry } from "./readFileWithMissingRetry";
export class ApiMessagesReadError extends Error {
    kind;
    originalError;
    constructor(kind, message, originalError) {
        super(message);
        this.kind = kind;
        this.originalError = originalError;
        this.name = "ApiMessagesReadError";
    }
}
function parseApiMessages(fileContent, taskId, filePath) {
    let parsedData;
    try {
        parsedData = JSON.parse(fileContent);
    }
    catch (error) {
        throw new ApiMessagesReadError("invalid", `Failed to parse API conversation history for ${taskId} at ${filePath}`, error);
    }
    if (!Array.isArray(parsedData)) {
        throw new ApiMessagesReadError("invalid", `API conversation history for ${taskId} at ${filePath} must be an array, got ${typeof parsedData}`);
    }
    return parsedData;
}
async function readApiMessagesFile(taskId, filePath) {
    let fileContent;
    try {
        fileContent = await readFileWithMissingRetry(filePath);
    }
    catch (error) {
        if (getErrorCode(error) === "ENOENT") {
            return undefined;
        }
        throw new ApiMessagesReadError("io_error", `Failed to read API conversation history for ${taskId} at ${filePath}`, error);
    }
    return parseApiMessages(fileContent, taskId, filePath);
}
export async function readApiMessages({ taskId, globalStoragePath, }) {
    const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId);
    const filePath = path.join(taskDir, GlobalFileNames.apiConversationHistory);
    const currentMessages = await readApiMessagesFile(taskId, filePath);
    if (currentMessages !== undefined) {
        return currentMessages;
    }
    const oldPath = path.join(taskDir, "claude_messages.json");
    const legacyMessages = await readApiMessagesFile(taskId, oldPath);
    if (legacyMessages === undefined) {
        return [];
    }
    // Persist the successfully parsed legacy history before deleting its source.
    // The next ordinary task-history save may not happen until after user input,
    // so returning the in-memory data alone would leave a data-loss window.
    console.warn(`[readApiMessages] Migrating legacy API conversation history for task ${taskId} from claude_messages.json to api_conversation_history.json.`);
    await safeWriteJson(filePath, legacyMessages, { merge: mergeApiMessageSnapshots });
    try {
        await fs.unlink(oldPath);
    }
    catch (error) {
        throw new ApiMessagesReadError("io_error", `Failed to remove migrated API conversation history for ${taskId} at ${oldPath}`, error);
    }
    return legacyMessages;
}
export async function saveApiMessages({ messages, taskId, globalStoragePath, merge = false, }) {
    ensureMessageIdentifiers(messages);
    const taskDir = await getTaskDirectoryPath(globalStoragePath, taskId);
    const filePath = path.join(taskDir, GlobalFileNames.apiConversationHistory);
    let savedMessages = messages;
    await safeWriteJson(filePath, messages, merge
        ? {
            merge: (existing, incoming) => {
                savedMessages = mergeApiMessageSnapshots(existing, incoming);
                return savedMessages;
            },
        }
        : undefined);
    return savedMessages;
}
//# sourceMappingURL=apiMessages.js.map