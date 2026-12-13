import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import { build } from "vite"

describe("packaged webview asset URLs", () => {
	test("resolves imported PNG and GIF assets relative to a non-root VS Code module URI", async () => {
		const outDir = await mkdtemp(path.join(tmpdir(), "roo-webview-assets-"))

		try {
			await build({
				configFile: path.resolve(import.meta.dirname, "../../vite.config.ts"),
				mode: "production",
				build: { outDir },
			})

			const assetNames = await readdir(path.join(outDir, "assets"))
			const entryName = assetNames.find((name) => name === "index.js")
			if (!entryName) throw new Error("Vite did not emit assets/index.js")
			const entry = await readFile(path.join(outDir, "assets", entryName), "utf8")
			const moduleUri = new URL(`assets/${entryName}`, "vscode-webview://test-authority/webview-ui/build/")

			for (const assetName of ["brain.png", "mandrill.gif"]) {
				expect(assetNames).toContain(assetName)
				const escapedAssetName = assetName.replace(".", "\\.")
				const assetReference = new RegExp(
					"new URL\\([\"'`]" + escapedAssetName + "[\"'`],import\\.meta\\.url\\)\\.href",
				)
				expect(entry).toMatch(assetReference)
				expect(new URL(assetName, moduleUri).href).toBe(
					`vscode-webview://test-authority/webview-ui/build/assets/${assetName}`,
				)
				expect(entry).not.toContain('"/assets/' + assetName + '"')
			}
		} finally {
			await rm(outDir, { recursive: true, force: true })
		}
	}, 60_000)
})
