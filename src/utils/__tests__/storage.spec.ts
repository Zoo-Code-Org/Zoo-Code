import path from "node:path"
import os from "node:os"
import * as vscode from "vscode"
import { makeWorkspaceConfiguration } from "../../test-utils/vscode"

vi.mock("fs/promises", async () => {
	const mod = await import("../../__mocks__/fs/promises")
	type FsPromisesMockModule = typeof mod & { default?: typeof mod }
	return (mod as FsPromisesMockModule).default ?? mod
})

describe("getStorageBasePath - customStoragePath", () => {
	const defaultPath = "/test/global-storage"

	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("fails closed if the storage setting cannot be read", async () => {
		const cause = new Error("Configuration unavailable")
		vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(() => {
			throw cause
		})
		const { mkdir, access } = await import("fs/promises")
		const { getStorageBasePath, getTaskDirectoryPath } = await import("../storage")
		const expected = { message: "Could not read Zoo's storage-path setting", cause }
		await expect(getStorageBasePath(defaultPath, true)).rejects.toMatchObject(expected)
		await expect(getTaskDirectoryPath(defaultPath, "task")).rejects.toMatchObject(expected)
		expect(mkdir).not.toHaveBeenCalled()
		expect(access).not.toHaveBeenCalled()
	})

	it("returns the configured custom path when it is writable", async () => {
		const customPath = "/test/storage/path"
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: customPath }),
		)

		const fsPromises = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")

		const result = await getStorageBasePath(defaultPath)

		expect(result).toBe(customPath)
		expect(fsPromises.mkdir).toHaveBeenCalledWith(customPath, { recursive: true })
		expect(fsPromises.access).toHaveBeenCalledWith(customPath, 7) // 7 = R_OK(4) | W_OK(2) | X_OK(1)
	})

	it("does not silently switch conversation storage roots when custom path is not writable", async () => {
		const customPath = "/test/storage/unwritable"

		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: customPath }),
		)

		const showErrorSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

		const fsPromises = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")

		await fsPromises.mkdir(customPath, { recursive: true })

		const accessMock = vi.mocked(fsPromises.access)
		accessMock.mockImplementationOnce(async (p) => {
			if (p === customPath) {
				const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				err.code = "EACCES"
				throw err
			}
			return Promise.resolve()
		})

		await expect(getStorageBasePath(defaultPath, true)).rejects.toThrow(
			"Configured Zoo storage path is unavailable",
		)
		expect(showErrorSpy).not.toHaveBeenCalled()
	})
	it("still reports the default-path fallback for non-history callers", async () => {
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: "/test/optional-storage" }),
		)
		const showError = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)
		const { access } = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")
		vi.mocked(access).mockRejectedValueOnce(new Error("Storage unavailable"))

		await expect(getStorageBasePath(defaultPath)).resolves.toBe(defaultPath)
		expect(showError).toHaveBeenCalledOnce()
	})

	it("returns the default path when customStoragePath is an empty string and does not touch fs", async () => {
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: "" }),
		)

		const fsPromises = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")

		const result = await getStorageBasePath(defaultPath)

		expect(result).toBe(defaultPath)
		expect(fsPromises.mkdir).not.toHaveBeenCalled()
		expect(fsPromises.access).not.toHaveBeenCalled()
	})

	it("rejects when custom storage creation fails and does not attempt access", async () => {
		const customPath = "/test/storage/failmkdir"

		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: customPath }),
		)

		const showErrorSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

		const fsPromises = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")

		const mkdirMock = vi.mocked(fsPromises.mkdir)
		mkdirMock.mockImplementationOnce(async (p) => {
			if (p === customPath) {
				const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				err.code = "EACCES"
				throw err
			}
			return undefined
		})

		await expect(getStorageBasePath(defaultPath, true)).rejects.toThrow(
			"Configured Zoo storage path is unavailable",
		)
		expect(vi.mocked(fsPromises.access)).not.toHaveBeenCalled()
		expect(showErrorSpy).not.toHaveBeenCalled()
	})

	it("passes the correct permission flags (R_OK | W_OK | X_OK) to fs.access", async () => {
		const customPath = "/test/storage/path"
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: customPath }),
		)

		const fsPromises = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")

		await getStorageBasePath(defaultPath)

		const constants = fsPromises.constants
		const expectedFlags = constants.R_OK | constants.W_OK | constants.X_OK

		expect(fsPromises.access).toHaveBeenCalledWith(customPath, expectedFlags)
	})

	it("rejects when custom storage is readable but not writable", async () => {
		const customPath = "/test/storage/readonly"
		vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue(
			makeWorkspaceConfiguration({ customStoragePath: customPath }),
		)

		const showErrorSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined)

		const fsPromises = await import("fs/promises")
		const { getStorageBasePath } = await import("../storage")

		const accessMock = vi.mocked(fsPromises.access)
		const constants = fsPromises.constants
		accessMock.mockImplementationOnce(async (p, mode) => {
			// Simulate readable (R_OK) but not writable/executable (W_OK | X_OK)
			if (p === customPath && mode && mode & (constants.W_OK | constants.X_OK)) {
				const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
				err.code = "EACCES"
				throw err
			}
			return Promise.resolve()
		})

		await expect(getStorageBasePath(defaultPath, true)).rejects.toThrow(
			"Configured Zoo storage path is unavailable",
		)
		expect(showErrorSpy).not.toHaveBeenCalled()
	})
})

describe("getTaskDirectoryPath writable guard", () => {
	it.each([true, false, undefined])(
		"checks task permissions only when required (requireWritable=%s)",
		async (requireWritable) => {
			const base = path.resolve("configured-storage")
			const task = path.join(base, "tasks", "test-task")
			const fs = await import("fs/promises")
			const { getTaskDirectoryPath } = await import("../storage")
			const config = vi
				.spyOn(vscode.workspace, "getConfiguration")
				.mockReturnValue(makeWorkspaceConfiguration({ customStoragePath: base }))
			const access = vi.mocked(fs.access)
			access.mockClear()
			const denied = Object.assign(new Error("Task directory is read-only"), { code: "EACCES" })
			try {
				access.mockResolvedValueOnce(undefined)
				if (requireWritable) {
					access.mockRejectedValueOnce(denied)
					await expect(getTaskDirectoryPath("fallback", "test-task", { requireWritable })).rejects.toBe(
						denied,
					)
					expect(access).toHaveBeenNthCalledWith(
						2,
						task,
						fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK,
					)
				} else {
					await expect(
						getTaskDirectoryPath(
							"fallback",
							"test-task",
							requireWritable === undefined ? undefined : { requireWritable },
						),
					).resolves.toBe(task)
					expect(access).toHaveBeenCalledOnce()
				}
				expect(access).toHaveBeenNthCalledWith(
					1,
					base,
					fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK,
				)
				access.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
				await expect(getTaskDirectoryPath("fallback", "test-task", { requireWritable: true })).resolves.toBe(
					task,
				)
			} finally {
				config.mockRestore()
			}
		},
	)
})

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"enforces write access on a real read-only task directory",
	async () => {
		const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		const fs = await import("fs/promises")
		const { getTaskDirectoryPath } = await import("../storage")
		const base = await actual.mkdtemp(path.join(os.tmpdir(), "zoo-storage-mode-"))
		const task = path.join(base, "tasks", "readonly")
		const config = vi
			.spyOn(vscode.workspace, "getConfiguration")
			.mockReturnValue(makeWorkspaceConfiguration({ customStoragePath: base }))
		try {
			await actual.mkdir(task, { recursive: true })
			await actual.chmod(task, 0o500)
			vi.mocked(fs.mkdir).mockImplementationOnce(actual.mkdir).mockImplementationOnce(actual.mkdir)
			vi.mocked(fs.access).mockImplementationOnce(actual.access).mockImplementationOnce(actual.access)
			await expect(getTaskDirectoryPath("fallback", "readonly", { requireWritable: true })).rejects.toMatchObject(
				{ code: "EACCES" },
			)
		} finally {
			config.mockRestore()
			await actual.chmod(task, 0o700)
			await actual.rm(base, { recursive: true, force: true })
		}
	},
)
