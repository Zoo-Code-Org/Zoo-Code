// npx vitest utils/__tests__/path.spec.ts

import os from "os"
import * as path from "path"

// `vscode` resolves to `src/__mocks__/vscode.js` (see src/vitest.config.ts
// resolve.alias). We import it here so the workspace-root tests can mutate
// the shared mock object directly; inline `vi.mock("vscode", ...)` is a no-op
// against a `resolve.alias` mapping.
import * as vscodeMock from "vscode"

import {
	arePathsEqual,
	getReadablePath,
	getTaskCwdPath,
	getWorkspacePath,
	getWorkspacePathForContext,
	toRelativePath,
} from "../path"

// Loose typing for the mock object — the file is plain JS and exposes a
// hand-rolled subset of the VS Code API.
const mockWorkspace = (
	vscodeMock as unknown as {
		workspace: {
			workspaceFolders: Array<{ uri: { fsPath: string }; name: string; index: number }> | undefined
			getWorkspaceFolder: (...args: unknown[]) => { uri: { fsPath: string } } | null | undefined
			getConfiguration: (section?: string) => { get: (key: string, defaultValue?: unknown) => unknown }
		}
		window: {
			activeTextEditor: { document: { uri: { fsPath: string } } } | null
			visibleTextEditors?: Array<{ document: { uri: { fsPath: string; scheme?: string } } }>
		}
	}
).workspace
const mockWindow = (
	vscodeMock as unknown as {
		window: {
			activeTextEditor: { document: { uri: { fsPath: string } } } | null
			visibleTextEditors?: Array<{ document: { uri: { fsPath: string; scheme?: string } } }>
		}
	}
).window

/**
 * Set the value returned for `zoo-code.workspace.rootResolution` in tests.
 * Pass `undefined` to fall back to the default ("activeEditor").
 */
function setRootResolution(value: "activeEditor" | "firstFolder" | undefined) {
	mockWorkspace.getConfiguration = (section?: string) => ({
		get: (key: string, defaultValue?: unknown) => {
			if (section === "zoo-code" && key === "workspace.rootResolution") {
				return value ?? defaultValue
			}
			return defaultValue
		},
	})
}

/**
 * Configure the mock workspace folders + active editor for a single test.
 * Returns a cleanup callback that restores the previous state.
 */
function withWorkspaceMock(opts: {
	folders?: Array<{ uri: { fsPath: string }; name: string; index: number }> | undefined
	getWorkspaceFolder?: (...args: unknown[]) => { uri: { fsPath: string } } | null | undefined
	activeEditor?: { document: { uri: { fsPath: string; scheme?: string } } } | null
	visibleEditors?: Array<{ document: { uri: { fsPath: string; scheme?: string } } }>
	getConfiguration?: (section?: string) => { get: (key: string, defaultValue?: unknown) => unknown }
}): () => void {
	const previousFolders = mockWorkspace.workspaceFolders
	const previousGetWorkspaceFolder = mockWorkspace.getWorkspaceFolder
	const previousActiveEditor = mockWindow.activeTextEditor
	const previousVisibleEditors = mockWindow.visibleTextEditors
	// Capture getConfiguration too: tests that mutate it must not leak a broken
	// mock into sibling tests if the outer beforeEach is ever changed or moved.
	const previousGetConfiguration = mockWorkspace.getConfiguration

	if ("folders" in opts) mockWorkspace.workspaceFolders = opts.folders
	if (opts.getWorkspaceFolder) mockWorkspace.getWorkspaceFolder = opts.getWorkspaceFolder
	if ("activeEditor" in opts) mockWindow.activeTextEditor = opts.activeEditor ?? null
	if ("visibleEditors" in opts) mockWindow.visibleTextEditors = opts.visibleEditors
	if (opts.getConfiguration) mockWorkspace.getConfiguration = opts.getConfiguration

	return () => {
		mockWorkspace.workspaceFolders = previousFolders
		mockWorkspace.getWorkspaceFolder = previousGetWorkspaceFolder
		mockWindow.activeTextEditor = previousActiveEditor
		mockWindow.visibleTextEditors = previousVisibleEditors
		mockWorkspace.getConfiguration = previousGetConfiguration
	}
}

describe("Path Utilities", () => {
	const originalPlatform = process.platform
	// Helper to mock VS Code configuration

	beforeEach(() => {
		// Default to legacy "activeEditor" behavior unless a test opts in.
		setRootResolution(undefined)
	})

	afterEach(() => {
		Object.defineProperty(process, "platform", {
			value: originalPlatform,
		})
	})

	describe("String.prototype.toPosix", () => {
		it("should convert backslashes to forward slashes", () => {
			const windowsPath = "C:\\Users\\test\\file.txt"
			expect(windowsPath.toPosix()).toBe("C:/Users/test/file.txt")
		})

		it("should not modify paths with forward slashes", () => {
			const unixPath = "/home/user/file.txt"
			expect(unixPath.toPosix()).toBe("/home/user/file.txt")
		})

		it("should preserve extended-length Windows paths", () => {
			const extendedPath = "\\\\?\\C:\\Very\\Long\\Path"
			expect(extendedPath.toPosix()).toBe("\\\\?\\C:\\Very\\Long\\Path")
		})
	})
	describe("getWorkspacePath", () => {
		it("should return the current workspace path", () => {
			const restore = withWorkspaceMock({
				folders: [{ uri: { fsPath: "/Users/test/project" }, name: "test", index: 0 }],
				activeEditor: null,
			})
			try {
				expect(getWorkspacePath()).toBe("/Users/test/project")
			} finally {
				restore()
			}
		})

		describe("rootResolution = 'activeEditor' (default)", () => {
			it("prefers the workspace folder containing the active editor", () => {
				setRootResolution("activeEditor")
				const restore = withWorkspaceMock({
					folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
					activeEditor: { document: { uri: { fsPath: "/test/workspaceFolder/file.ts" } } },
					getWorkspaceFolder: () => ({ uri: { fsPath: "/test/workspaceFolder" } }),
				})
				try {
					expect(getWorkspacePath()).toBe("/test/workspaceFolder")
				} finally {
					restore()
				}
			})

			it("falls back to workspaceFolders[0] when the active file is outside any workspace folder", () => {
				setRootResolution("activeEditor")
				const restore = withWorkspaceMock({
					folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
					activeEditor: { document: { uri: { fsPath: "/somewhere/else/file.ts" } } },
					getWorkspaceFolder: () => null,
				})
				try {
					expect(getWorkspacePath()).toBe("/test/workspace")
				} finally {
					restore()
				}
			})

			// defaultCwdPath removed (#0040): no caller passed a value; empty stays empty.
			it("returns an empty path with no folders and no active editor", () => {
				setRootResolution("activeEditor")
				const restore = withWorkspaceMock({
					folders: undefined,
					activeEditor: null,
					getWorkspaceFolder: () => null,
				})
				try {
					expect(getWorkspacePath()).toBe("")
				} finally {
					restore()
				}
			})
		})

		describe("rootResolution = 'firstFolder'", () => {
			it("ignores the active editor and always returns workspaceFolders[0]", () => {
				setRootResolution("firstFolder")
				const restore = withWorkspaceMock({
					folders: [
						{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 },
						{ uri: { fsPath: "/test/secondary" }, name: "secondary", index: 1 },
					],
					activeEditor: { document: { uri: { fsPath: "/test/secondary/file.ts" } } },
					getWorkspaceFolder: () => ({ uri: { fsPath: "/test/secondary" } }),
				})
				try {
					expect(getWorkspacePath()).toBe("/test/workspace")
				} finally {
					restore()
				}
			})

			it("does not consult getWorkspaceFolder at all", () => {
				setRootResolution("firstFolder")
				const spy = vi.fn(() => ({ uri: { fsPath: "/test/secondary" } }))
				const restore = withWorkspaceMock({
					folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
					activeEditor: { document: { uri: { fsPath: "/test/secondary/file.ts" } } },
					getWorkspaceFolder: spy,
				})
				try {
					getWorkspacePath()
					expect(spy).not.toHaveBeenCalled()
				} finally {
					restore()
				}
			})

			it("returns an empty path in firstFolder mode with no folders", () => {
				setRootResolution("firstFolder")
				const restore = withWorkspaceMock({
					folders: undefined,
					activeEditor: null,
					getWorkspaceFolder: () => null,
				})
				try {
					expect(getWorkspacePath()).toBe("")
				} finally {
					restore()
				}
			})
		})

		it("falls back to default behavior when reading the setting throws", () => {
			// Route the throwing config mock through withWorkspaceMock so it is
			// restored by the cleanup callback and cannot leak into sibling tests.
			const restore = withWorkspaceMock({
				folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
				activeEditor: { document: { uri: { fsPath: "/test/workspaceFolder/file.ts" } } },
				getWorkspaceFolder: () => ({ uri: { fsPath: "/test/workspaceFolder" } }),
				getConfiguration: () => {
					throw new Error("not available in this context")
				},
			})
			try {
				// Should not throw and should resolve via active-editor logic.
				expect(getWorkspacePath()).toBe("/test/workspaceFolder")
			} finally {
				restore()
			}
		})
	})

	describe("getWorkspacePathForContext", () => {
		it("(activeEditor) returns the workspace folder for the given path", () => {
			setRootResolution("activeEditor")
			const restore = withWorkspaceMock({
				folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
				activeEditor: null,
				getWorkspaceFolder: (uri: unknown) => {
					const u = uri as { fsPath?: string } | undefined
					if (u?.fsPath?.startsWith("/some/other/workspace")) {
						return { uri: { fsPath: "/some/other/workspace" } }
					}
					return null
				},
			})
			try {
				expect(getWorkspacePathForContext("/some/other/workspace/file.ts")).toBe("/some/other/workspace")
			} finally {
				restore()
			}
		})

		it("(activeEditor) falls back to getWorkspacePath when the context path has no workspace folder", () => {
			setRootResolution("activeEditor")
			// contextPath is provided but getWorkspaceFolder returns null, exercising
			// the console.debug fallback branch in getWorkspacePathForContext.
			const restore = withWorkspaceMock({
				folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
				activeEditor: null,
				getWorkspaceFolder: () => null,
			})
			try {
				expect(getWorkspacePathForContext("/unknown/path/file.ts")).toBe("/test/workspace")
			} finally {
				restore()
			}
		})

		it("(firstFolder) ignores the context path and returns workspaceFolders[0]", () => {
			setRootResolution("firstFolder")
			const spy = vi.fn(() => ({ uri: { fsPath: "/some/other/workspace" } }))
			const restore = withWorkspaceMock({
				folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
				activeEditor: null,
				getWorkspaceFolder: spy,
			})
			try {
				expect(getWorkspacePathForContext("/some/other/workspace/file.ts")).toBe("/test/workspace")
				// Should not have looked up the context path's workspace folder.
				expect(spy).not.toHaveBeenCalled()
			} finally {
				restore()
			}
		})
	})
	describe("arePathsEqual", () => {
		describe("on Windows", () => {
			beforeEach(() => {
				Object.defineProperty(process, "platform", {
					value: "win32",
				})
			})

			it("should compare paths case-insensitively", () => {
				expect(arePathsEqual("C:\\Users\\Test", "c:\\users\\test")).toBe(true)
			})

			it("should handle different path separators", () => {
				// Convert both paths to use forward slashes after normalization
				const path1 = path.normalize("C:\\Users\\Test").replace(/\\/g, "/")
				const path2 = path.normalize("C:/Users/Test").replace(/\\/g, "/")
				expect(arePathsEqual(path1, path2)).toBe(true)
			})

			it("should normalize paths with ../", () => {
				// Convert both paths to use forward slashes after normalization
				const path1 = path.normalize("C:\\Users\\Test\\..\\Test").replace(/\\/g, "/")
				const path2 = path.normalize("C:\\Users\\Test").replace(/\\/g, "/")
				expect(arePathsEqual(path1, path2)).toBe(true)
			})
		})

		describe("on POSIX", () => {
			beforeEach(() => {
				Object.defineProperty(process, "platform", {
					value: "darwin",
				})
			})

			it("should compare paths case-sensitively", () => {
				expect(arePathsEqual("/Users/Test", "/Users/test")).toBe(false)
			})

			it("should normalize paths", () => {
				expect(arePathsEqual("/Users/./Test", "/Users/Test")).toBe(true)
			})

			it("should handle trailing slashes", () => {
				expect(arePathsEqual("/Users/Test/", "/Users/Test")).toBe(true)
			})
		})

		describe("edge cases", () => {
			it("should handle undefined paths", () => {
				expect(arePathsEqual(undefined, undefined)).toBe(true)
				expect(arePathsEqual("/test", undefined)).toBe(false)
				expect(arePathsEqual(undefined, "/test")).toBe(false)
			})

			it("should handle root paths with trailing slashes", () => {
				expect(arePathsEqual("/", "/")).toBe(true)
				expect(arePathsEqual("C:\\", "C:\\")).toBe(true)
			})
		})
	})

	describe("getReadablePath", () => {
		// Display cases assume a workspace is open; rootless shows absolute.
		let previousFolders: typeof mockWorkspace.workspaceFolders
		beforeEach(() => {
			previousFolders = mockWorkspace.workspaceFolders
			mockWorkspace.workspaceFolders = [{ uri: { fsPath: "/Users/test/project" }, name: "test", index: 0 }]
		})
		afterEach(() => {
			mockWorkspace.workspaceFolders = previousFolders
		})

		const homeDir = os.homedir()
		const desktop = path.join(homeDir, "Desktop")
		const cwd = process.platform === "win32" ? "C:\\Users\\test\\project" : "/Users/test/project"

		it("should return basename when path equals cwd", () => {
			expect(getReadablePath(cwd, cwd)).toBe("project")
		})

		it("should return relative path when inside cwd", () => {
			const filePath =
				process.platform === "win32"
					? "C:\\Users\\test\\project\\src\\file.txt"
					: "/Users/test/project/src/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe("src/file.txt")
		})
		it("should return absolute path when outside cwd", () => {
			const filePath =
				process.platform === "win32" ? "C:\\Users\\test\\other\\file.txt" : "/Users/test/other/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe(filePath.toPosix())
		})

		it("should handle Desktop as cwd", () => {
			const filePath = path.join(desktop, "file.txt")
			expect(getReadablePath(desktop, filePath)).toBe(filePath.toPosix())
		})

		it("should return the full path for a relative file when home is cwd", () => {
			expect(getReadablePath(homeDir, "notes.txt")).toBe(path.join(homeDir, "notes.txt").toPosix())
		})

		it("should return the full path for an absolute file when home is cwd", () => {
			const filePath = path.join(homeDir, "file.txt")
			expect(getReadablePath(homeDir, filePath)).toBe(filePath.toPosix())
		})

		it("should return the full path rootless even for a file-folder cwd", () => {
			// Thread 9835: basename-only rows hid sensitive locations.
			const restore = withWorkspaceMock({ folders: undefined, activeEditor: null })
			mockWorkspace.workspaceFolders = undefined
			try {
				const sshDir = path.join(os.homedir(), ".ssh")
				expect(getReadablePath(sshDir, "authorized_keys")).toBe(path.join(sshDir, "authorized_keys").toPosix())
			} finally {
				restore()
			}
		})

		it("should return empty string when relative path is undefined", () => {
			expect(getReadablePath(cwd)).toBe("")
		})

		it("should return cwd basename when relative path is empty string", () => {
			// Empty string resolves to cwd, which returns basename
			expect(getReadablePath(cwd, "")).toBe("project")
		})

		it("should handle parent directory traversal", () => {
			const filePath =
				process.platform === "win32" ? "C:\\Users\\test\\other\\file.txt" : "/Users/test/other/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe(filePath.toPosix())
		})

		it("should normalize paths with redundant segments", () => {
			const filePath =
				process.platform === "win32"
					? "C:\\Users\\test\\project\\src\\file.txt"
					: "/Users/test/project/./src/../src/file.txt"
			expect(getReadablePath(cwd, filePath)).toBe("src/file.txt")
		})
	})
})

// Issue #1271: with no workspace folder open the task still needs a working
// directory. The anchor must be a directory that exists on the user's system
// and tab mention values cut against it must resolve back to the open files.
describe("getTaskCwdPath (issue #1271: no workspace open)", () => {
	it("returns the workspace folder when one is open", () => {
		const cleanup = withWorkspaceMock({
			folders: [{ uri: { fsPath: "/test/workspace" }, name: "test", index: 0 }],
			activeEditor: { document: { uri: { fsPath: "/elsewhere/file.ts", scheme: "file" } } },
		})
		try {
			expect(getTaskCwdPath()).toBe("/test/workspace")
		} finally {
			cleanup()
		}
	})

	it("returns the active editor's directory without a workspace", () => {
		const cleanup = withWorkspaceMock({
			folders: undefined,
			activeEditor: {
				document: { uri: { fsPath: "/home/test/desktop-projects/notes/ideas.md", scheme: "file" } },
			},
		})
		try {
			expect(getTaskCwdPath()).toBe("/home/test/desktop-projects/notes")
		} finally {
			cleanup()
		}
	})

	it("returns the home directory without a workspace and without an editor", () => {
		const cleanup = withWorkspaceMock({ folders: undefined, activeEditor: null })
		try {
			expect(getTaskCwdPath()).toBe(os.homedir())
		} finally {
			cleanup()
		}
	})

	it("falls back to a visible file editor when no active text editor has focus", () => {
		const cleanup = withWorkspaceMock({
			folders: undefined,
			activeEditor: null,
			visibleEditors: [
				{ document: { uri: { fsPath: "/chat/tab.md", scheme: "file" } } },
				{ document: { uri: { fsPath: "/home/test/notes/plan.md", scheme: "file" } } },
			],
		})
		try {
			// First visible file editor wins (chat-focused case, thread 9829).
			expect(getTaskCwdPath()).toBe("/chat")
		} finally {
			cleanup()
		}
	})

	it("returns the home directory when the active editor has a non-file scheme", () => {
		const cleanup = withWorkspaceMock({
			folders: undefined,
			activeEditor: {
				document: { uri: { fsPath: "/untitled-buffer/draft.md", scheme: "untitled" } },
			},
		})
		try {
			expect(getTaskCwdPath()).toBe(os.homedir())
		} finally {
			cleanup()
		}
	})

	it("never anchors to a constructed Desktop path, even with a lowercase home", () => {
		const homeSpy = vi.spyOn(os, "homedir").mockReturnValue("/home/test/desktop")
		const cleanup = withWorkspaceMock({ folders: undefined, activeEditor: null })
		try {
			const anchor = getTaskCwdPath()
			expect(anchor).toBe("/home/test/desktop")
			expect(anchor).not.toBe(path.join("/home/test/desktop", "Desktop"))
		} finally {
			homeSpy.mockRestore()
			cleanup()
		}
	})

	// Algebra pin only (thread 9990): resolve(anchor, relative) cannot fail;
	// the failing-capable proof lives in mentions index.spec.ts. The
	// mention-resolution proof for these values lives at the resolver layer:
	// src/core/mentions/__tests__/index.spec.ts calls parseMentions itself
	// instead of rebuilding the resolver steps.
	it.each([
		["a file next to the anchor", "/home/test/desktop-projects/notes/plan.md"],
		["a file in a subdirectory", "/home/test/desktop-projects/notes/src/deep/module.ts"],
		["a file outside the anchor tree", "/elsewhere/projects/site/index.html"],
		["a file whose name has spaces", "/home/test/desktop-projects/notes/my notes/plan v2.md"],
	])("mention value round-trips for %s", (_label, tabPath) => {
		// Fully resolve fixtures before the assertion: on Windows path.resolve
		// adds the current drive to a drive-less absolute path while
		// path.normalize does not, so both sides must resolve the same way.
		const resolvedTabPath = path.resolve(tabPath)
		const editorPath = path.resolve("/home/test/desktop-projects/notes/ideas.md")
		const cleanup = withWorkspaceMock({
			folders: undefined,
			activeEditor: {
				document: { uri: { fsPath: editorPath, scheme: "file" } },
			},
		})
		try {
			const anchor = getTaskCwdPath()
			const mentionValue = "/" + toRelativePath(resolvedTabPath, anchor)
			// parseMentions strips the leading slash before path.resolve
			expect(path.resolve(anchor, mentionValue.slice(1))).toBe(resolvedTabPath)
		} finally {
			cleanup()
		}
	})
})
