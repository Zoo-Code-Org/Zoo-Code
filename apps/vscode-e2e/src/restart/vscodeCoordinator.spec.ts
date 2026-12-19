import * as assert from "node:assert/strict"
import { test } from "node:test"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { runRestartPhase } from "./vscodeCoordinator"

void test("stops the owned process when a restart driver does not finish", { timeout: 10_000 }, async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "zoo-restart-timeout-"))
	const script = path.join(root, "driver.cjs")
	const marker = path.join(root, "pid")
	await fs.writeFile(
		script,
		`require("node:fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);`,
	)
	try {
		await assert.rejects(
			runRestartPhase(
				{
					vscodeExecutablePath: process.execPath,
					extensionDevelopmentPath: root,
					extensionTestsPath: root,
					scenario: "timeout",
					workspace: { root, workspace: script, userData: root, extensions: root, results: root },
					environment: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
					expectedExitPolicies: [],
					phaseTimeoutMs: 1500,
				},
				"create",
			),
			/phase timed out/,
		)
		const pid = Number(await fs.readFile(marker, "utf8"))
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
	} finally {
		await fs.rm(root, { recursive: true, force: true })
	}
})
