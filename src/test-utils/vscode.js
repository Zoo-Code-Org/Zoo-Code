import { vi } from "vitest";
export function makePosition(line = 0, character = 0) {
    return { line, character };
}
export function makeRange(startLine = 0, startCharacter = 0, endLine = startLine, endCharacter = startCharacter) {
    return {
        start: makePosition(startLine, startCharacter),
        end: makePosition(endLine, endCharacter),
    };
}
export function makeSelection(line = 0, character = 0) {
    const position = makePosition(line, character);
    return { anchor: position, active: position };
}
export function makeUri(fsPath, overrides = {}) {
    // Uri is class-backed in VS Code; this structural double cast keeps the fake local and explicit.
    return {
        scheme: "file",
        authority: "",
        path: fsPath,
        query: "",
        fragment: "",
        fsPath,
        with: vi.fn(),
        toString: vi.fn(() => fsPath),
        toJSON: vi.fn(() => ({ fsPath })),
        ...overrides,
    };
}
export function makeTextDocument(overrides = {}) {
    const uri = overrides.uri ?? makeUri("/mock/workspace/test.txt");
    const text = overrides.getText?.() ?? "";
    const lines = text.split("\n");
    const lineAt = vi.fn((line) => {
        const lineText = lines[line] ?? "";
        return {
            lineNumber: line,
            text: lineText,
            range: makeRange(line, 0, line, lineText.length),
            rangeIncludingLineBreak: makeRange(line, 0, line, lineText.length),
            firstNonWhitespaceCharacterIndex: lineText.search(/\S|$/),
            isEmptyOrWhitespace: lineText.trim().length === 0,
        };
    });
    return {
        uri,
        fileName: uri.fsPath,
        isUntitled: false,
        languageId: "plaintext",
        version: 1,
        isDirty: false,
        isClosed: false,
        save: vi.fn().mockResolvedValue(true),
        eol: 1,
        lineCount: text === "" ? 0 : lines.length,
        encoding: "utf8",
        getText: vi.fn(() => text),
        getWordRangeAtPosition: vi.fn(),
        lineAt,
        offsetAt: vi.fn(),
        positionAt: vi.fn(),
        validateRange: vi.fn((range) => range),
        validatePosition: vi.fn((position) => position),
        ...overrides,
    };
}
export function makeTextEditor(overrides = {}) {
    const document = overrides.document ?? makeTextDocument();
    const selection = overrides.selection ?? makeSelection();
    return {
        document,
        selection,
        selections: [selection],
        visibleRanges: [makeRange()],
        options: {},
        viewColumn: 1,
        edit: vi.fn().mockResolvedValue(true),
        insertSnippet: vi.fn().mockResolvedValue(true),
        setDecorations: vi.fn(),
        revealRange: vi.fn(),
        ...overrides,
    };
}
export function makeDisposable(overrides = {}) {
    return { dispose: vi.fn(), ...overrides };
}
export function makeCompositeDisposable(...subscriptions) {
    return makeDisposable({
        dispose: () => subscriptions.splice(0).forEach((subscription) => subscription?.dispose()),
    });
}
export function makeEventEmitter() {
    const listeners = new Set();
    const event = ((listener) => {
        listeners.add(listener);
        return makeDisposable({ dispose: () => listeners.delete(listener) });
    });
    return {
        event,
        fire: (value) => listeners.forEach((listener) => listener(value)),
        dispose: () => listeners.clear(),
    };
}
export function makeWorkspaceConfiguration(values = {}) {
    return {
        get: vi.fn((section, defaultValue) => (section in values ? values[section] : defaultValue)),
        has: vi.fn((section) => section in values),
        inspect: vi.fn(),
        update: vi.fn().mockResolvedValue(undefined),
    };
}
export function makeExtensionContext(overrides = {}) {
    const makeMemento = () => ({
        get: vi.fn(),
        update: vi.fn().mockResolvedValue(undefined),
        keys: vi.fn(() => []),
    });
    return {
        subscriptions: [],
        workspaceState: makeMemento(),
        globalState: makeMemento(),
        secrets: {
            get: vi.fn(),
            store: vi.fn().mockResolvedValue(undefined),
            delete: vi.fn().mockResolvedValue(undefined),
            onDidChange: new Map(),
        },
        extensionPath: "/mock/extension",
        extensionUri: makeUri("/mock/extension"),
        storagePath: "/mock/storage",
        globalStoragePath: "/mock/global-storage",
        logPath: "/mock/logs",
        extensionMode: 1,
        environmentVariableCollection: {},
        asAbsolutePath: (relativePath) => `/mock/extension/${relativePath}`,
        ...overrides,
    };
}
//# sourceMappingURL=vscode.js.map