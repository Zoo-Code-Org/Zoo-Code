import fs from "node:fs/promises"
import path from "node:path"
import { writeFileAtomic } from "./fs-atomic.ts"

const REQUIRED_OUTPUTS = {
	extensionEntry: "src/dist/extension.js",
	webviewScript: "src/webview-ui/build/assets/index.js",
	webviewStyles: "src/webview-ui/build/assets/index.css",
} as const

// EvalHostPreparation.LaunchRequiresBuildOutputs: build exit status alone
// does not prove that VS Code has an extension entry and a working webview.
export async function verifyHostBuildOutputs(root: string, diagnosticsPath: string): Promise<void> {
	const checks = await Promise.all(
		Object.entries(REQUIRED_OUTPUTS).map(async ([name, relative]) => {
			const stat = await fs.lstat(path.join(root, relative)).catch((error: unknown) => {
				if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
				throw error
			})
			return { name, ready: stat?.isFile() === true && stat.size > 0 }
		}),
	)
	// Fixed readiness labels only. Never publish host logs, settings, or keys.
	await fs.mkdir(path.dirname(diagnosticsPath), { recursive: true })
	await writeFileAtomic(
		diagnosticsPath,
		checks.map((check) => `${check.name}: ${check.ready ? "ready" : "missing-or-invalid"}\n`).join(""),
	)
	const missing = checks.filter((check) => !check.ready).map((check) => check.name)
	if (missing.length > 0) throw new Error(`prepared host build outputs are missing or invalid: ${missing.join(", ")}`)
}
