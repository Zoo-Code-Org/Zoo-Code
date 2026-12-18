import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { downloadAndUnzipVSCode } from "@vscode/test-electron"
import { build } from "esbuild"
import { _electron } from "@playwright/test"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, "../..")
const packageJson = JSON.parse(await readFile(path.join(here, "package.json"), "utf8"))
const temporary = await mkdtemp(path.join(tmpdir(), "zoo-draft-e2e-"))
try {
	const extension = path.join(temporary, "extension")
	const workspace = path.join(temporary, "workspace")
	await mkdir(extension)
	await mkdir(workspace)
	const manifest = JSON.parse(await readFile(path.join(root, "src/package.json"), "utf8"))
	// This fixture loads the production helper in the host without activating unrelated services.
	await writeFile(
		path.join(extension, "package.json"),
		JSON.stringify({
			name: "worktree-draft-test",
			publisher: "zoo-test",
			version: "0.0.0",
			engines: { vscode: "^1.100.0" },
			contributes: { languages: manifest.contributes.languages },
		}),
	)
	const testPath = path.join(temporary, "test.cjs")

	await build({
		entryPoints: [path.join(here, "worktree-draft/index.ts")],
		outfile: testPath,
		bundle: true,
		platform: "node",
		format: "cjs",
		external: ["vscode"],
	})
	const vscodeExecutablePath = await downloadAndUnzipVSCode({
		version: process.env.VSCODE_VERSION || packageJson.devDependencies["@types/vscode"],
	})
	const ready = path.join(temporary, "ready.json")
	const app = await _electron.launch({
		executablePath: vscodeExecutablePath,
		args: [
			workspace,
			`--extensionDevelopmentPath=${extension}`,
			`--extensionTestsPath=${testPath}`,
			"--disable-extensions",
			"--skip-welcome",
			"--skip-release-notes",
			"--disable-workspace-trust",
			"--no-sandbox",
			`--user-data-dir=${path.join(temporary, "user-data")}`,
			`--extensions-dir=${path.join(temporary, "extensions")}`,
		],
		env: { ...process.env, ZOO_DRAFT_WORKSPACE: workspace, ZOO_DRAFT_READY: ready },
		timeout: 60_000,
	})
	try {
		const page = await app.firstWindow()
		page.setDefaultTimeout(30_000)

		const waitStage = async (stage) => {
			const deadline = Date.now() + 60_000
			while (Date.now() < deadline) {
				try {
					const value = JSON.parse(await readFile(ready, "utf8"))
					if (value.stage === "failed") throw new Error(value.error)
					if (value.stage === stage) return value
				} catch (error) {
					if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error
				}
				await new Promise((resolve) => setTimeout(resolve, 50))
			}
			throw new Error(`Timed out waiting for ${stage}`)
		}
		await waitStage("cancel")
		const input = page.locator(".quick-input-widget input").first()
		await input.waitFor({ state: "visible" })
		assert.equal(path.basename(await input.inputValue()), ".worktreeinclude")
		await input.press("Escape")
		for (const stage of ["save", "save-live-link", "save-dangling-link", "save-error"]) {
			const { destination } = await waitStage(stage)
			await input.waitFor({ state: "visible" })
			await input.fill(destination)
			await input.press("Enter")
			if (stage === "save-live-link" || stage === "save-dangling-link") {
				await page
					.getByText(".worktreeinclude already exists. Are you sure you want to overwrite it?", {
						exact: true,
					})
					.waitFor()
				await input.press("Enter")
			}
		}
		const result = await waitStage("done")
		for (const line of result.completed) console.log(line)
		await writeFile(ready + ".finished", "done")
		console.log("PASS: real Save As cancellation, explicit path, and save error")
	} catch (error) {
		console.error(await readFile(ready, "utf8").catch(() => "No fixture result"))
		const page = app.windows()[0]
		if (page) {
			await mkdir(path.join(here, "test-failures"), { recursive: true })
			await page.screenshot({ path: path.join(here, "test-failures", "worktree-draft.png") })
			console.error((await page.locator("body").innerText()).slice(-2500))
		}
		throw error
	} finally {
		await app.close()
	}
} finally {
	await rm(temporary, { recursive: true, force: true })
}
