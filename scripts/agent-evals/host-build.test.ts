import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { it } from "node:test"
import { verifyHostBuildOutputs } from "./host-build.ts"

// These are the real extension entry and webview assets. Keep the oracle
// independent of the implementation's required-output list.
const files = ["src/dist/extension.js", "src/webview-ui/build/assets/index.js", "src/webview-ui/build/assets/index.css"]
const kinds = ["missing", "empty", "directory", "file"] as const

it("launch readiness requires all three nonempty regular build outputs", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "host-build-property-"))
	try {
		for (const extension of kinds)
			for (const script of kinds)
				for (const styles of kinds) {
					const inputs = [extension, script, styles]
					const root = path.join(dir, inputs.join("-"))
					for (const [index, kind] of inputs.entries()) {
						const relative = files[index]
						assert.ok(relative)
						const target = path.join(root, relative)
						if (kind === "missing") continue
						await fs.mkdir(path.dirname(target), { recursive: true })
						if (kind === "directory") await fs.mkdir(target)
						else await fs.writeFile(target, kind === "empty" ? "" : "build output")
					}
					const diagnostic = path.join(root, "artifacts", "preparation-diagnostics.txt")
					const check = verifyHostBuildOutputs(root, diagnostic)
					if (inputs.every((kind) => kind === "file")) await check
					else await assert.rejects(check, /prepared host build outputs are missing or invalid/)
					const report = await fs.readFile(diagnostic, "utf8")
					const expected = ["extensionEntry", "webviewScript", "webviewStyles"]
						.map((name, index) => `${name}: ${inputs[index] === "file" ? "ready" : "missing-or-invalid"}\n`)
						.join("")
					assert.equal(report, expected, inputs.join("/"))
				}
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

it("rejects a symlink instead of accepting a file outside the build", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "host-build-link-"))
	try {
		for (const file of files) {
			await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
			await fs.writeFile(path.join(root, file), "build output")
		}
		const target = path.join(root, "src/dist/extension.js")
		await fs.rename(target, path.join(root, "outside.js"))
		await fs.symlink(path.join(root, "outside.js"), target)
		await assert.rejects(verifyHostBuildOutputs(root, path.join(root, "diagnostics.txt")), /extensionEntry/)
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
