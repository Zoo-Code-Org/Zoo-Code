export function loadRipgrep() {
    try {
        return require("@vscode/ripgrep");
    }
    catch (error) {
        return {
            loadError: error instanceof Error ? error.message : String(error),
        };
    }
}
//# sourceMappingURL=loadRipgrep.js.map