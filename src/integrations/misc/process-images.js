import * as vscode from "vscode";
import fs from "fs/promises";
import * as path from "path";
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
async function readImageAsDataUrl(imagePath) {
    const buffer = await fs.readFile(imagePath);
    const base64 = buffer.toString("base64");
    const mimeType = getMimeType(imagePath);
    return `data:${mimeType};base64,${base64}`;
}
export async function selectImages() {
    const options = {
        canSelectMany: true,
        openLabel: "Select",
        filters: {
            Images: ["png", "jpg", "jpeg", "webp"], // supported by anthropic and openrouter
        },
    };
    const fileUris = await vscode.window.showOpenDialog(options);
    if (!fileUris || fileUris.length === 0) {
        return [];
    }
    return await Promise.all(fileUris.map((uri) => readImageAsDataUrl(uri.fsPath)));
}
/**
 * Prompts the user to pick one or more files from disk. Image files are read
 * as base64 data URLs when the active model accepts image attachments; all other
 * selections (and images when vision is unavailable) are returned as paths so
 * the composer can insert `@path` mentions instead.
 */
export async function selectFiles(allowImages) {
    const fileUris = await vscode.window.showOpenDialog({
        canSelectMany: true,
        openLabel: "Select",
    });
    if (!fileUris || fileUris.length === 0) {
        return { images: [], filePaths: [] };
    }
    const images = [];
    const filePaths = [];
    for (const uri of fileUris) {
        const ext = path.extname(uri.fsPath).toLowerCase();
        if (allowImages && IMAGE_EXTENSIONS.has(ext)) {
            images.push(await readImageAsDataUrl(uri.fsPath));
        }
        else {
            filePaths.push(uri.fsPath);
        }
    }
    return { images, filePaths };
}
function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
        case ".png":
            return "image/png";
        case ".jpeg":
        case ".jpg":
            return "image/jpeg";
        case ".webp":
            return "image/webp";
        default:
            throw new Error(`Unsupported file type: ${ext}`);
    }
}
//# sourceMappingURL=process-images.js.map