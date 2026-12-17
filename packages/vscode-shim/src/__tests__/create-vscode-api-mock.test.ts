import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createVSCodeAPIMock } from "../api/create-vscode-api-mock.js"
import type { Disposable } from "../interfaces/workspace.js"

// Members the extension reads or subscribes on vscode.env during activate()
// (src/extension.ts: i18n language, updateTelemetryState telemetry pair).
// One missing member throws during activate() and the CLI cannot start.
const REQUIRED_ENV_MEMBERS = [
	"appName",
	"appRoot",
	"language",
	"machineId",
	"sessionId",
	"remoteName",
	"shell",
	"uriScheme",
	"uiKind",
	"openExternal",
	"clipboard",
	"isTelemetryEnabled",
	"onDidChangeTelemetryEnabled",
] as const

function buildMock() {
	const storageDir = mkdtempSync(path.join(tmpdir(), "vscode-shim-env-mock-"))
	return createVSCodeAPIMock(
		"/tmp/zoo-extension-root",
		"/tmp/zoo-workspace",
		{ machineId: "test-machine-id", sessionId: "test-session-id" },
		{ storageDir },
	)
}

describe("createVSCodeAPIMock env surface", () => {
	it.each(REQUIRED_ENV_MEMBERS)("activation smoke: defines vscode.env.%s", (member) => {
		const api = buildMock()
		expect(member in api.env, `vscode.env.${member} must be defined for activation`).toBe(true)
	})

	it("activation smoke: reads isTelemetryEnabled as a boolean, default false", () => {
		const api = buildMock()
		expect(typeof api.env.isTelemetryEnabled).toBe("boolean")
		expect(api.env.isTelemetryEnabled).toBe(false)
	})

	it("activation smoke: subscribes onDidChangeTelemetryEnabled and gets a disposable", () => {
		const api = buildMock()
		expect(typeof api.env.onDidChangeTelemetryEnabled).toBe("function")
		const disposable: Disposable = api.env.onDidChangeTelemetryEnabled(() => {})
		expect(typeof disposable.dispose).toBe("function")
		disposable.dispose()
	})
})

describe("env.onDidChangeTelemetryEnabled delivery", () => {
	it("delivers fired values to an active subscriber and stops after dispose", () => {
		const api = buildMock()
		const seen: boolean[] = []
		const disposable = api.env.onDidChangeTelemetryEnabled((enabled: boolean) => {
			seen.push(enabled)
		})
		api.env._onDidChangeTelemetryEnabled.fire(true)
		api.env._onDidChangeTelemetryEnabled.fire(false)
		expect(seen).toStrictEqual([true, false])
		disposable.dispose()
		api.env._onDidChangeTelemetryEnabled.fire(true)
		expect(seen).toStrictEqual([true, false])
	})

	it("delivers to every subscriber and only to active ones", () => {
		const api = buildMock()
		const first: boolean[] = []
		const second: boolean[] = []
		const firstDisposable = api.env.onDidChangeTelemetryEnabled((enabled: boolean) => {
			first.push(enabled)
		})
		api.env.onDidChangeTelemetryEnabled((enabled: boolean) => {
			second.push(enabled)
		})
		api.env._onDidChangeTelemetryEnabled.fire(true)
		firstDisposable.dispose()
		api.env._onDidChangeTelemetryEnabled.fire(false)
		expect(first).toStrictEqual([true])
		expect(second).toStrictEqual([true, false])
	})
})
