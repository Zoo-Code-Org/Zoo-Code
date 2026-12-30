// npx vitest core/mentions/__tests__/index.spec.ts

import { execFileSync } from "child_process"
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

	it("does not follow a linked folder out of the workspace in a remote message", async () => {
		const elsewhere = path.join(root, "elsewhere")
		await fs.mkdir(elsewhere)
		await fs.writeFile(path.join(elsewhere, "secret.txt"), "private text")
		// A junction, because Windows creates other links only with extra rights.
		await fs.symlink(elsewhere, path.join(cwd, "linked"), "junction")

		for (const mention of ["@/linked/", "@/linked/secret.txt"]) {
			const [content] = await contentsOf(mention, true)
			expect(content).toContain("outside the workspace")
			expect(content).not.toMatch(/private text|secret\.txt\n/)
			expect((await contentsOf(mention))[0]).toContain("private text")
		}
	})

	it("does not follow a linked file out of the workspace in a remote message", async (context) => {
		const link = path.join(cwd, "linked.txt")
		const linked = await fs.symlink(path.join(root, "outside.txt"), link).then(
			() => true,
			(error) => error.code !== "EPERM",
		)
		// Windows refuses file links without extra rights.
		if (!linked) return context.skip()

		const [content] = await contentsOf("@/linked.txt", true)
		expect(content).toContain("outside the workspace")
		expect(content).not.toContain("private text")
		expect((await contentsOf("@/linked.txt"))[0]).toContain("private text")
	})

	it("includes a workspace file in a remote message", async () => {
		expect((await contentsOf("@/inside.txt", true))[0]).toContain("project text")
	})

	it("does not include a file in a remote message when the workspace folder is gone", async () => {
		Object.assign(workspace, { workspaceFolders: [{ uri: { fsPath: path.join(root, "deleted") } }] })
		const [content] = await contentsOf("@/../outside.txt", true)
		expect(content).toContain("outside the workspace")
		expect(content).not.toContain("private text")
	})

	it("includes a file in a remote message when the workspace is a whole drive", async () => {
		Object.assign(workspace, { workspaceFolders: [{ uri: { fsPath: path.parse(cwd).root } }] })
		expect((await contentsOf("@/inside.txt", true))[0]).toContain("project text")
	})

	it("still includes a file outside the workspace that was typed in the IDE", async () => {
		expect((await contentsOf("@/../outside.txt"))[0]).toContain("private text")
	})
})

describe("parseMentions - Git in a workspace that is a folder inside a larger repository", () => {
	let root: string
	let cwd: string
	let both: string
	let outsideOnly: string

	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim()
	const write = (inside: string, outside: string) =>
		Promise.all([
			fs.writeFile(path.join(cwd, "inside.txt"), inside),
			fs.writeFile(path.join(root, "outside.txt"), outside),
		])
	const expand = async (text: string, workspaceOnly?: boolean) =>
		(await parseMentions(text, cwd, undefined, undefined, false, true, 50, undefined, "code", workspaceOnly)).text

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-git-mentions-"))
		cwd = path.join(root, "project")
		await fs.mkdir(cwd)
		git("init", "-q")
		await write("project one\n", "private one\n")
		git("add", ".")
		git("commit", "-q", "--no-gpg-sign", "-m", "change both")
		both = git("rev-parse", "HEAD")
		await write("project one\n", "private two\n")
		git("commit", "-q", "--no-gpg-sign", "-am", "secret plan")
		outsideOnly = git("rev-parse", "HEAD")
		await write("project three\n", "private three\n")
	})

	afterAll(() => fs.rm(root, { recursive: true, force: true }))

	it("limits the working changes of a remote message to the workspace", async () => {
		const text = await expand("@git-changes", true)
		expect(text).toContain("project three")
		expect(text).not.toMatch(/private|outside\.txt/)
		expect(await expand("@git-changes")).toContain("private three")
	})

	it("limits a commit in a remote message to the workspace", async () => {
		const text = await expand(`@${both}`, true)
		expect(text).toContain("project one")
		expect(text).not.toMatch(/private|outside\.txt/)
		expect(await expand(`@${both}`)).toContain("private one")
	})

	it("says nothing about a commit without workspace changes in a remote message", async () => {
		const text = await expand(`@${outsideOnly}`, true)
		expect(text).toContain("No changes in the workspace")
		expect(text).not.toMatch(/private|outside\.txt|secret plan/)
		expect(await expand(`@${outsideOnly}`)).toContain("secret plan")
	})
})
