import * as vscode from "vscode";
/** Resolved per call because the host, not this bundle, decides whether image parts exist. */
function resolveImagePartFactory() {
    const dataPart = Reflect.get(vscode, "LanguageModelDataPart");
    const image = typeof dataPart === "function" ? Reflect.get(dataPart, "image") : undefined;
    return typeof image === "function"
        ? (data, mimeType) => Reflect.apply(image, dataPart, [data, mimeType])
        : undefined;
}
export function canCreateImageParts() {
    return resolveImagePartFactory() !== undefined;
}
/** Returns undefined on hosts that cannot carry image data. */
export function createImagePart(data, mimeType) {
    return resolveImagePartFactory()?.(data, mimeType);
}
export function createUserMessage(parts) {
    // Hosts that support image parts accept them as content; the older typings just do not declare them.
    return vscode.LanguageModelChatMessage.User(parts);
}
//# sourceMappingURL=vscode-lm-image-part.js.map