import * as assert from "node:assert/strict"
import * as vscode from "vscode"
import { runProviderCredentialWindows } from "../../multi-window/providerCredentialsCoordinator"

suite("Provider credentials across VS Code windows", function () {
	this.timeout(120_000)
	test("keeps endpoint and key pairs intact across windows and reset with a fresh host", async () => {
		const extension = vscode.extensions.getExtension("ZooCodeOrganization.zoo-code")
		assert.ok(extension)
		const version: unknown = extension.packageJSON.version
		assert.equal(typeof version, "string")
		if (typeof version === "string")
			await runProviderCredentialWindows(process.execPath, extension.extensionPath, version)
	})
})
