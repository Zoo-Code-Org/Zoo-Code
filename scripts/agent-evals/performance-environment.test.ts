import assert from "node:assert/strict"
import { it } from "node:test"
import { replayEnvironment } from "../../apps/vscode-e2e/src/heap/environment.ts"

it("keeps replay host credentials and parent configuration out of the child", () => {
	const parent = {
		PATH: "/bin",
		DISPLAY: ":1",
		SOLHEIM_API_KEY: "secret",
		GH_TOKEN: "secret",
		NODE_OPTIONS: "--require=untrusted",
		HOME: "/parent",
	}
	const environment = replayEnvironment(parent, "/isolated")
	assert.deepEqual(
		Object.keys(environment).sort(),
		["DISPLAY", "HOME", "PATH", "USERPROFILE", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"].sort(),
	)
	assert.equal(environment.HOME, "/isolated")
	assert.equal(environment.DISPLAY, ":1")
	environment.PATH = "changed"
	assert.equal(replayEnvironment(parent, "/isolated").PATH, "/bin")
})
