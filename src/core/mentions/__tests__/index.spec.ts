// npx vitest core/mentions/__tests__/index.spec.ts

import fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import { workspace } from "vscode"

import { parseMentions } from "../index"

// Mock vscode
vi.mock("vscode", () => ({
	window: {
		showErrorMessage: vi.fn(),
	},
	workspace: { workspaceFolders: undefined },
}))

// Mock i18n
vi.mock("../../../i18n", () => ({
	t: vi.fn((key: string) => key),
}))

describe("parseMentions - URL mention handling", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("should replace URL mentions with quoted URL reference", async () => {
		const result = await parseMentions("Check @https://example.com", "/test")

		// URL mentions are now replaced with a quoted reference (no fetching)
		expect(result.text).toContain("'https://example.com'")
	})
})

describe("parseMentions - files outside the workspace", () => {
	let root: string
	let cwd: string

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-mentions-"))
		cwd = path.join(root, "project")
		await fs.mkdir(cwd)
		await fs.writeFile(path.join(cwd, "inside.txt"), "project text")
		await fs.writeFile(path.join(root, "outside.txt"), "private text")
		Object.assign(workspace, { workspaceFolders: [{ uri: { fsPath: cwd } }] })
	})

	afterEach(() => fs.rm(root, { recursive: true, force: true }))

	const contentsOf = async (text: string, workspaceOnly?: boolean) => {
		const { contentBlocks } = await parseMentions(
			text,
			cwd,
			undefined,
			undefined,
			false,
			true,
			50,
			undefined,
			"code",
			workspaceOnly,
		)
		return contentBlocks.map(({ content }) => content)
	}

	it.each(["@/../outside.txt", "@/../"])("does not include %s in a remote message", async (mention) => {
		const [content] = await contentsOf(mention, true)
		expect(content).toContain("outside the workspace")
		expect(content).not.toContain("private text")
		expect(content).not.toContain("outside.txt\n")
	})

	it("includes a workspace file in a remote message", async () => {
		expect((await contentsOf("@/inside.txt", true))[0]).toContain("project text")
	})

	it("still includes a file outside the workspace that was typed in the IDE", async () => {
		expect((await contentsOf("@/../outside.txt"))[0]).toContain("private text")
	})
})
