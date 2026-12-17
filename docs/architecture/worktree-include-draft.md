# Worktree include editor draft

The Worktrees view can open a draft from `.gitignore`. The extension passes the patterns to `openTextDocument({ content, language: "ignore" })` and displays the untitled document. It does not assign a file path or write `.worktreeinclude`.

Review the patterns, then use Save As to save `.worktreeinclude` at the repository root. A host message shows the expected path. Closing the draft or cancelling Save As leaves the workspace unchanged. If Save As fails, VS Code keeps the draft. The Worktrees view polls the saved include status every three seconds.

The existing `createWorktreeInclude` message name remains for compatibility, but success now means that the editor displayed the draft. It does not mean that a file was saved. The core service no longer has a file-creation method. Reads of existing include files and worktree creation are unchanged.

VS Code documents the untitled document contract in its [API reference](https://code.visualstudio.com/api/references/vscode-api#workspace.openTextDocument). An explicit Save As is a user-selected editor operation. This change does not add a filesystem guard to VS Code's save operation.

Validation includes package-local handler and UI tests, the bounded `WorktreeIncludeWrite` model, and a real extension-host test:

```sh
xvfb-run -a pnpm --filter @roo-code/vscode-e2e test:worktree-draft
```

The extension-host test uses the production draft helper and a temporary workspace. It checks untitled document contents, discard with existing files and links, Save As cancellation, an explicit destination, and a permission-denied save. It uses the VS Code version pinned in the E2E package. The permission case runs on Linux with a normal user identity. Code QA uses separate filesystem integration tests for worktree copy behavior on Windows.
