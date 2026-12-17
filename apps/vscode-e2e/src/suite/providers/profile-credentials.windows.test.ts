import * as assert from "node:assert/strict"
import * as vscode from "vscode"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { trackOwnedProcess, stopOwnedProcesses } from "../../multi-window/ownedProcesses"
import { runProviderCredentialWindows } from "../../multi-window/providerCredentialsCoordinator"

suite("Provider credentials across VS Code windows", function () {
	this.timeout(120_000)
	test("keeps endpoint and key pairs intact across live windows and a fresh host", async () => {
		const extension = vscode.extensions.getExtension("ZooCodeOrganization.zoo-code")
		assert.ok(extension)
		const version: unknown = extension.packageJSON.version
		assert.equal(typeof version, "string")
		if (typeof version === "string")
			await runProviderCredentialWindows(process.execPath, extension.extensionPath, version)
	})
	test("stops every owned process even when drivers do not handle shutdown", async () => {
		for (const count of [1, 2, 3]) {
			const children = Array.from({ length: count }, () => {
				const child = spawn(
					process.execPath,
					["-e", `process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000)`],
					{
						env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
						stdio: ["ignore", "ignore", "ignore", "ipc"],
						detached: process.platform !== "win32",
					},
				)
				return { owned: trackOwnedProcess(child), ready: once(child, "message") }
			})
			try {
				let timer: ReturnType<typeof setTimeout> | undefined
				try {
					await Promise.race([
						Promise.all(children.map((child) => child.ready)),
						new Promise((_, reject) => {
							timer = setTimeout(() => reject(new Error("Owned test processes did not start")), 10_000)
						}),
					])
				} finally {
					clearTimeout(timer)
				}
				await stopOwnedProcesses(
					children.map((child) => child.owned),
					0,
				)
				for (const { owned } of children) {
					assert.ok(owned.process.exitCode !== null || owned.process.signalCode !== null)
				}
			} finally {
				await Promise.all(
					children.map(async ({ owned }) => {
						if (owned.process.exitCode === null && owned.process.signalCode === null)
							owned.process.kill("SIGKILL")
						await owned.closed
					}),
				)
			}
		}
	})
})
