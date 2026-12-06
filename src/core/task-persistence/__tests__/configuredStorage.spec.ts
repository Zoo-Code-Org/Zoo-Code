import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"

import { getTaskDirectoryPath } from "../../../utils/storage"
import { makeWorkspaceConfiguration } from "../../../test-utils/vscode"
import { TaskHistoryStore } from "../TaskHistoryStore"

it("does not open or create default history when the configured root is a file", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-configured-storage-"))
	const defaultRoot = path.join(root, "default")
	const customPath = path.join(root, "unavailable")
	const config = vi
		.spyOn(vscode.workspace, "getConfiguration")
		.mockReturnValue(makeWorkspaceConfiguration({ customStoragePath: customPath }))
	const store = new TaskHistoryStore(defaultRoot)
	try {
		await fs.mkdir(defaultRoot)
		await fs.writeFile(customPath, "This is a file, not a directory")
		await expect(getTaskDirectoryPath(defaultRoot, "task")).rejects.toThrow(
			"Configured Zoo storage path is unavailable",
		)
		await expect(store.reconcile({ forceRefresh: true })).rejects.toThrow(
			"Configured Zoo storage path is unavailable",
		)
		expect(await fs.readdir(defaultRoot)).toEqual([])
	} finally {
		store.dispose()
		config.mockRestore()
		await fs.rm(root, { recursive: true, force: true })
	}
})
