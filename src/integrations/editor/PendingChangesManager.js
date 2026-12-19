import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import * as diff from "diff";
function createSimpleEmitter() {
    const listeners = new Set();
    return {
        event: (listener) => {
            listeners.add(listener);
            return {
                dispose: () => {
                    listeners.delete(listener);
                },
            };
        },
        fire: (data) => {
            for (const listener of listeners) {
                listener(data);
            }
        },
        dispose: () => {
            listeners.clear();
        },
    };
}
/** Computes a zero-context patch and line totals between baseline and current content. */
export function computePendingPatch(baselineContent, currentContent) {
    const patch = diff.structuredPatch("a", "b", baselineContent, currentContent, "", "", { context: 0 });
    let added = 0;
    let removed = 0;
    for (const hunk of patch.hunks) {
        for (const line of hunk.lines) {
            if (line.startsWith("+")) {
                added++;
            }
            else if (line.startsWith("-")) {
                removed++;
            }
        }
    }
    return { patch, hunks: patch.hunks, added, removed };
}
/** Advances baseline content by accepting a single hunk without disturbing other hunks. */
export function acceptHunkInContent(baselineContent, currentContent, hunkIndex) {
    const { patch, hunks } = computePendingPatch(baselineContent, currentContent);
    if (hunkIndex < 0 || hunkIndex >= hunks.length) {
        return null;
    }
    if (hunks.length === 1) {
        return currentContent;
    }
    const updated = diff.applyPatch(baselineContent, { ...patch, hunks: [hunks[hunkIndex]] });
    return typeof updated === "string" ? updated : null;
}
/** Reverts a single hunk inside current content back to its baseline lines. */
export function rejectHunkInContent(baselineContent, currentContent, hunkIndex) {
    const { patch, hunks } = computePendingPatch(baselineContent, currentContent);
    if (hunkIndex < 0 || hunkIndex >= hunks.length) {
        return null;
    }
    if (hunks.length === 1) {
        return baselineContent;
    }
    const reversed = diff.reversePatch({ ...patch, hunks: [hunks[hunkIndex]] });
    const updated = diff.applyPatch(currentContent, reversed);
    return typeof updated === "string" ? updated : null;
}
/** Returns the minimal changed character span between two strings so WorkspaceEdit preserves cursor context. */
export function getMinimalEditSpan(oldText, newText) {
    if (oldText === newText) {
        return null;
    }
    let start = 0;
    const minLen = Math.min(oldText.length, newText.length);
    while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
        start++;
    }
    let oldEnd = oldText.length;
    let newEnd = newText.length;
    while (oldEnd > start && newEnd > start && oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)) {
        oldEnd--;
        newEnd--;
    }
    return {
        start,
        end: oldEnd,
        replacement: newText.slice(start, newEnd),
    };
}
/** Maps patch hunks into 0-based line positions for CodeLens and line decorations. */
export function mapHunksToLines(hunks, lineCount) {
    const safeMaxLine = Math.max(0, lineCount - 1);
    return hunks.map((hunk, index) => {
        let deletedCount = 0;
        for (const line of hunk.lines) {
            if (line.startsWith("-")) {
                deletedCount++;
            }
        }
        const isPureDeletion = hunk.newLines === 0;
        const isEofDelete = isPureDeletion && hunk.newStart > lineCount - 1 && lineCount > 0;
        const anchorLine = Math.min(Math.max(0, hunk.newStart - 1), safeMaxLine);
        const addedStartLine = !isPureDeletion ? Math.min(Math.max(0, hunk.newStart - 1), safeMaxLine) : null;
        const addedEndLine = addedStartLine !== null ? Math.min(addedStartLine + Math.max(0, hunk.newLines - 1), safeMaxLine) : null;
        return {
            index,
            hunk,
            anchorLine,
            addedStartLine,
            addedEndLine,
            deletedCount,
            isEofDelete,
        };
    });
}
/**
 * Tracks unreviewed AI file edits, provides inline Accept/Reject CodeLens & line decorations
 * in VS Code editors, and notifies webviews with per-file summaries.
 */
export class PendingChangesManager {
    static instance;
    static getInstance() {
        if (!PendingChangesManager.instance) {
            PendingChangesManager.instance = new PendingChangesManager();
        }
        return PendingChangesManager.instance;
    }
    /** Resets the singleton instance (for tests). */
    static resetInstance() {
        PendingChangesManager.instance?.dispose();
        PendingChangesManager.instance = undefined;
    }
    trackedFiles = new Map();
    disposables = [];
    onDidChangeCodeLensesEmitter = createSimpleEmitter();
    onDidChangePendingChangesEmitter = createSimpleEmitter();
    onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;
    onDidChangePendingChanges = this.onDidChangePendingChangesEmitter.event;
    addedDecorationType;
    removedDecorationType;
    isRegistered = false;
    /** Registers CodeLens, decorations, commands, and document listeners once on activation. */
    register(context) {
        if (this.isRegistered) {
            return;
        }
        this.isRegistered = true;
        if (typeof vscode.window?.createTextEditorDecorationType === "function") {
            this.addedDecorationType = vscode.window.createTextEditorDecorationType({
                isWholeLine: true,
                backgroundColor: "rgba(46, 160, 67, 0.16)",
                overviewRulerColor: "rgba(46, 160, 67, 0.7)",
                overviewRulerLane: vscode.OverviewRulerLane?.Left ?? 1,
            });
            this.removedDecorationType = vscode.window.createTextEditorDecorationType({
                isWholeLine: true,
                borderWidth: "1px 0 0 0",
                borderStyle: "solid",
                borderColor: "rgba(248, 81, 73, 0.55)",
                overviewRulerColor: "rgba(248, 81, 73, 0.7)",
                overviewRulerLane: vscode.OverviewRulerLane?.Left ?? 1,
            });
            this.disposables.push(this.addedDecorationType, this.removedDecorationType);
        }
        if (typeof vscode.languages?.registerCodeLensProvider === "function") {
            this.disposables.push(vscode.languages.registerCodeLensProvider({ scheme: "file" }, this));
        }
        if (typeof vscode.commands?.registerCommand === "function") {
            this.disposables.push(vscode.commands.registerCommand("zoo-code.acceptPendingHunk", (uriString, hunkIndex) => this.acceptHunk(uriString, hunkIndex)), vscode.commands.registerCommand("zoo-code.rejectPendingHunk", (uriString, hunkIndex) => this.rejectHunk(uriString, hunkIndex)), vscode.commands.registerCommand("zoo-code.acceptPendingFile", (target) => this.acceptFile(target)), vscode.commands.registerCommand("zoo-code.rejectPendingFile", (target) => this.rejectFile(target)), vscode.commands.registerCommand("zoo-code.acceptAllPendingChanges", () => this.acceptAll()), vscode.commands.registerCommand("zoo-code.rejectAllPendingChanges", () => this.rejectAll()));
        }
        if (typeof vscode.window?.onDidChangeVisibleTextEditors === "function") {
            this.disposables.push(vscode.window.onDidChangeVisibleTextEditors((editors) => {
                for (const editor of editors) {
                    this.refreshEditorDecorations(editor);
                }
            }));
        }
        if (typeof vscode.workspace?.onDidChangeTextDocument === "function") {
            this.disposables.push(vscode.workspace.onDidChangeTextDocument((event) => {
                const key = this.resolveTrackedKey(event.document.uri.fsPath);
                if (!key) {
                    return;
                }
                const entry = this.trackedFiles.get(key);
                if (!entry) {
                    return;
                }
                const text = event.document.getText();
                if (text === entry.lastKnownContent) {
                    return;
                }
                entry.lastKnownContent = text;
                const { hunks } = computePendingPatch(entry.baselineContent, text);
                if (hunks.length === 0) {
                    this.trackedFiles.delete(key);
                }
                this.notifyAll();
            }));
        }
        if (typeof vscode.workspace?.onDidDeleteFiles === "function") {
            this.disposables.push(vscode.workspace.onDidDeleteFiles((event) => {
                let removedAny = false;
                for (const uri of event.files) {
                    const key = this.resolveTrackedKey(uri.fsPath);
                    if (key && this.trackedFiles.delete(key)) {
                        removedAny = true;
                    }
                }
                if (removedAny) {
                    this.notifyAll();
                }
            }));
        }
        context.subscriptions.push(this);
    }
    /** Records a saved AI edit against the original baseline before the first unreviewed edit. */
    recordChange(input) {
        const key = path.resolve(input.absolutePath);
        if (input.autoApproved) {
            if (this.trackedFiles.delete(key)) {
                this.notifyAll();
            }
            return;
        }
        const existing = this.trackedFiles.get(key);
        const baselineContent = existing ? existing.baselineContent : input.baselineContent;
        const isNewFile = existing ? existing.isNewFile : input.isNewFile;
        // One file has one owner: the task that wrote it last. A rejected edit from an older
        // task must not resurface under that task once a newer one has touched the file.
        const taskId = input.taskId ?? existing?.taskId;
        const recordedAt = existing ? existing.recordedAt : (input.recordedAt ?? Date.now());
        const { hunks } = computePendingPatch(baselineContent, input.currentContent);
        if (hunks.length === 0) {
            if (existing) {
                this.trackedFiles.delete(key);
                this.notifyAll();
            }
            return;
        }
        this.trackedFiles.set(key, {
            absolutePath: key,
            relPath: input.relPath,
            baselineContent,
            lastKnownContent: input.currentContent,
            isNewFile,
            taskId,
            recordedAt,
        });
        this.notifyAll();
    }
    /**
     * Returns current pending file summaries.
     *
     * Pass a `taskId` to scope the result to one task's edits, which is what the task view
     * needs; omit it for the editors and commands that act on the whole workspace.
     */
    getSummaries(taskId) {
        const summaries = [];
        for (const entry of this.trackedFiles.values()) {
            if (taskId !== undefined && entry.taskId !== taskId) {
                continue;
            }
            const current = this.getLiveText(entry);
            const { hunks, added, removed } = computePendingPatch(entry.baselineContent, current);
            if (hunks.length === 0) {
                continue;
            }
            summaries.push({
                path: entry.relPath,
                absolutePath: entry.absolutePath,
                added,
                removed,
                isNewFile: entry.isNewFile,
                hunkCount: hunks.length,
                taskId: entry.taskId,
            });
        }
        return summaries;
    }
    /** Provides Accept / Reject CodeLens actions above each pending hunk in an open editor. */
    provideCodeLenses(document) {
        const key = this.resolveTrackedKey(document.uri.fsPath);
        if (!key) {
            return [];
        }
        const entry = this.trackedFiles.get(key);
        if (!entry) {
            return [];
        }
        const currentText = document.getText();
        const { hunks } = computePendingPatch(entry.baselineContent, currentText);
        const mapped = mapHunksToLines(hunks, document.lineCount);
        const uriString = document.uri.toString();
        const lenses = [];
        for (const item of mapped) {
            const range = new vscode.Range(item.anchorLine, 0, item.anchorLine, 0);
            const makeLens = (title, command, args) => typeof vscode.CodeLens === "function"
                ? new vscode.CodeLens(range, { title, command, arguments: args })
                : { range, command: { title, command, arguments: args }, isResolved: true };
            lenses.push(makeLens("$(check) Accept", "zoo-code.acceptPendingHunk", [uriString, item.index]), makeLens("$(close) Reject", "zoo-code.rejectPendingHunk", [uriString, item.index]));
        }
        return lenses;
    }
    /** Accepts one hunk in the target file, leaving remaining hunks pending. */
    async acceptHunk(target, hunkIndex) {
        const key = this.resolveTrackedKey(target);
        if (!key) {
            return false;
        }
        const entry = this.trackedFiles.get(key);
        if (!entry) {
            return false;
        }
        const current = await this.readCurrentContent(entry);
        const nextBaseline = acceptHunkInContent(entry.baselineContent, current, hunkIndex);
        if (nextBaseline === null) {
            return false;
        }
        entry.baselineContent = nextBaseline;
        entry.lastKnownContent = current;
        const { hunks } = computePendingPatch(entry.baselineContent, current);
        if (hunks.length === 0) {
            this.trackedFiles.delete(key);
        }
        this.notifyAll();
        return true;
    }
    /** Rejects (reverts) one hunk in the target file back to baseline lines. */
    async rejectHunk(target, hunkIndex) {
        const key = this.resolveTrackedKey(target);
        if (!key) {
            return false;
        }
        const entry = this.trackedFiles.get(key);
        if (!entry) {
            return false;
        }
        const current = await this.readCurrentContent(entry);
        const nextCurrent = rejectHunkInContent(entry.baselineContent, current, hunkIndex);
        if (nextCurrent === null) {
            return false;
        }
        await this.writeFileContent(entry.absolutePath, nextCurrent);
        entry.lastKnownContent = nextCurrent;
        const { hunks } = computePendingPatch(entry.baselineContent, nextCurrent);
        if (hunks.length === 0) {
            this.trackedFiles.delete(key);
        }
        this.notifyAll();
        return true;
    }
    /** Accepts all pending hunks for a single file. */
    acceptFile(target) {
        const key = this.resolveTrackedKey(target);
        if (!key) {
            return false;
        }
        const deleted = this.trackedFiles.delete(key);
        if (deleted) {
            this.notifyAll();
        }
        return deleted;
    }
    /** Deletes the file from disk and stops tracking it. Used by the task view's Delete action. */
    async deleteFile(target) {
        const key = this.resolveTrackedKey(target);
        if (!key) {
            return false;
        }
        await this.deleteFileFromDisk(key);
        const removed = this.trackedFiles.delete(key);
        this.notifyAll();
        return removed;
    }
    /** Rejects (reverts) all pending changes for a single file. */
    async rejectFile(target) {
        const key = this.resolveTrackedKey(target);
        if (!key) {
            return false;
        }
        const entry = this.trackedFiles.get(key);
        if (!entry) {
            return false;
        }
        if (entry.isNewFile) {
            await this.deleteFileFromDisk(entry.absolutePath);
        }
        else {
            await this.writeFileContent(entry.absolutePath, entry.baselineContent);
        }
        this.trackedFiles.delete(key);
        this.notifyAll();
        return true;
    }
    /** Accepts every pending change, or only the ones owned by `taskId` when given. */
    acceptAll(taskId) {
        const keys = taskId === undefined ? Array.from(this.trackedFiles.keys()) : this.keysForTask(taskId);
        if (keys.length === 0) {
            return;
        }
        for (const key of keys) {
            this.trackedFiles.delete(key);
        }
        this.notifyAll();
    }
    /**
     * Rejects (reverts) every pending change, or only the ones owned by `taskId` when given.
     * When `afterTimestamp` is given, only files that became pending after that time are reverted.
     */
    async rejectAll(taskId, afterTimestamp) {
        let keys = taskId === undefined ? Array.from(this.trackedFiles.keys()) : this.keysForTask(taskId);
        if (afterTimestamp !== undefined) {
            keys = keys.filter((key) => (this.trackedFiles.get(key)?.recordedAt ?? 0) > afterTimestamp);
        }
        for (const key of keys) {
            await this.rejectFile(key);
        }
    }
    /** Keys of the tracked files owned by a task. */
    keysForTask(taskId) {
        const keys = [];
        for (const [key, entry] of this.trackedFiles) {
            if (entry.taskId === taskId) {
                keys.push(key);
            }
        }
        return keys;
    }
    dispose() {
        this.trackedFiles.clear();
        this.onDidChangeCodeLensesEmitter.dispose();
        this.onDidChangePendingChangesEmitter.dispose();
        while (this.disposables.length > 0) {
            this.disposables.pop()?.dispose();
        }
        this.isRegistered = false;
    }
    resolveTrackedKey(target) {
        let fsPath = target;
        if (target.startsWith("file://")) {
            try {
                fsPath = vscode.Uri.parse(target).fsPath;
            }
            catch {
                fsPath = target;
            }
        }
        const resolved = path.resolve(fsPath);
        if (this.trackedFiles.has(resolved)) {
            return resolved;
        }
        const normalizedTarget = target.replace(/\\/g, "/").replace(/^\.\//, "");
        for (const [key, entry] of this.trackedFiles.entries()) {
            const normalizedRel = entry.relPath.replace(/\\/g, "/").replace(/^\.\//, "");
            if (normalizedRel === normalizedTarget || entry.absolutePath === target) {
                return key;
            }
        }
        return undefined;
    }
    getLiveText(entry) {
        const openDoc = vscode.workspace?.textDocuments?.find((doc) => path.resolve(doc.uri.fsPath) === entry.absolutePath);
        return openDoc ? openDoc.getText() : entry.lastKnownContent;
    }
    async readCurrentContent(entry) {
        const openDoc = vscode.workspace?.textDocuments?.find((doc) => path.resolve(doc.uri.fsPath) === entry.absolutePath);
        if (openDoc) {
            return openDoc.getText();
        }
        try {
            return await fs.readFile(entry.absolutePath, "utf8");
        }
        catch {
            return entry.lastKnownContent;
        }
    }
    async writeFileContent(absolutePath, content) {
        const uri = vscode.Uri.file(absolutePath);
        if (typeof vscode.workspace?.openTextDocument === "function" &&
            typeof vscode.workspace?.applyEdit === "function") {
            try {
                const doc = await vscode.workspace.openTextDocument(uri);
                const currentText = doc.getText();
                const span = getMinimalEditSpan(currentText, content);
                if (span) {
                    const edit = new vscode.WorkspaceEdit();
                    edit.replace(uri, new vscode.Range(doc.positionAt(span.start), doc.positionAt(span.end)), span.replacement);
                    await vscode.workspace.applyEdit(edit);
                    await doc.save();
                }
                return;
            }
            catch {
                // Fall back to direct filesystem write when VS Code document API is unavailable
            }
        }
        await fs.writeFile(absolutePath, content, "utf8");
    }
    async deleteFileFromDisk(absolutePath) {
        if (typeof vscode.workspace?.fs?.delete === "function") {
            try {
                await vscode.workspace.fs.delete(vscode.Uri.file(absolutePath), { useTrash: false });
                return;
            }
            catch {
                // Ignore missing file or fall through to fs.unlink
            }
        }
        try {
            await fs.unlink(absolutePath);
        }
        catch {
            // File may already be removed
        }
    }
    refreshVisibleEditors() {
        const editors = vscode.window?.visibleTextEditors ?? [];
        for (const editor of editors) {
            this.refreshEditorDecorations(editor);
        }
    }
    refreshEditorDecorations(editor) {
        if (!this.addedDecorationType || !this.removedDecorationType) {
            return;
        }
        const key = this.resolveTrackedKey(editor.document.uri.fsPath);
        const entry = key ? this.trackedFiles.get(key) : undefined;
        if (!entry) {
            editor.setDecorations(this.addedDecorationType, []);
            editor.setDecorations(this.removedDecorationType, []);
            return;
        }
        const { hunks } = computePendingPatch(entry.baselineContent, editor.document.getText());
        const mapped = mapHunksToLines(hunks, editor.document.lineCount);
        const addedRanges = [];
        const removedDecorations = [];
        for (const item of mapped) {
            if (item.addedStartLine !== null && item.addedEndLine !== null) {
                const endLineLength = editor.document.lineAt(item.addedEndLine).text.length;
                addedRanges.push(new vscode.Range(item.addedStartLine, 0, item.addedEndLine, endLineLength));
            }
            if (item.deletedCount > 0) {
                const lineTextLength = editor.document.lineAt(item.anchorLine).text.length;
                removedDecorations.push({
                    range: new vscode.Range(item.anchorLine, 0, item.anchorLine, lineTextLength),
                    renderOptions: item.addedStartLine === null
                        ? {
                            after: {
                                contentText: `  −${item.deletedCount}`,
                                color: "rgba(248, 81, 73, 0.85)",
                            },
                        }
                        : undefined,
                });
            }
        }
        editor.setDecorations(this.addedDecorationType, addedRanges);
        editor.setDecorations(this.removedDecorationType, removedDecorations);
    }
    notifyAll() {
        this.refreshVisibleEditors();
        this.onDidChangeCodeLensesEmitter.fire();
        this.onDidChangePendingChangesEmitter.fire(this.getSummaries());
    }
}
//# sourceMappingURL=PendingChangesManager.js.map