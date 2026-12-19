import * as vscode from "vscode";
import { Package } from "../../shared/package";
import { getStorageBasePath } from "../../utils/storage";
import { buildDiagnosticsReport } from "./report";
export async function createDiagnosticsReport(options) {
    try {
        const colorThemeKind = (() => {
            switch (vscode.window.activeColorTheme.kind) {
                case vscode.ColorThemeKind.Light:
                    return "light";
                case vscode.ColorThemeKind.Dark:
                    return "dark";
                case vscode.ColorThemeKind.HighContrast:
                    return "highContrast";
                case vscode.ColorThemeKind.HighContrastLight:
                    return "highContrastLight";
                default:
                    return "unknown";
            }
        })();
        const storagePath = await getStorageBasePath(options.context.globalStorageUri.fsPath);
        const report = await buildDiagnosticsReport({
            providers: options.providers,
            storagePath,
            version: Package.version,
            releaseChannel: Package.releaseChannel,
            environment: {
                vscodeVersion: vscode.version,
                appName: vscode.env.appName,
                uiKind: vscode.env.uiKind === vscode.UIKind.Desktop
                    ? "desktop"
                    : vscode.env.uiKind === vscode.UIKind.Web
                        ? "web"
                        : "unknown",
                platform: process.platform,
                architecture: process.arch,
                locale: vscode.env.language,
                remote: Boolean(vscode.env.remoteName),
                workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
                customStorageConfigured: Boolean(vscode.workspace.getConfiguration(Package.name).get("customStoragePath", "")),
                colorThemeKind,
            },
        });
        const json = JSON.stringify(report, null, 2);
        const [openResult, copyResult] = await Promise.allSettled([
            vscode.workspace
                .openTextDocument({ content: json, language: "json" })
                .then((document) => vscode.window.showTextDocument(document, { preview: true })),
            vscode.env.clipboard.writeText(json),
        ]);
        if (openResult.status === "fulfilled" && copyResult.status === "fulfilled") {
            await vscode.window.showInformationMessage("Zoo Code: redacted diagnostics copied and opened for review. No data was uploaded.");
        }
        else {
            if (openResult.status === "rejected")
                options.outputChannel.appendLine("[createDiagnosticsReport] open failed");
            if (copyResult.status === "rejected")
                options.outputChannel.appendLine("[createDiagnosticsReport] copy failed");
            await vscode.window.showWarningMessage("Zoo Code created the diagnostics report, but could not open or copy every result. No data was uploaded.");
        }
    }
    catch (error) {
        const category = error instanceof Error ? error.name : "UnknownError";
        options.outputChannel.appendLine(`[createDiagnosticsReport] failed: ${category}`);
        await vscode.window.showErrorMessage("Zoo Code could not create the diagnostics report.");
    }
}
//# sourceMappingURL=command.js.map