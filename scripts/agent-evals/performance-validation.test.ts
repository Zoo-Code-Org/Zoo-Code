import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { it } from "node:test"
import {
	assertOverheadRevisions,
	assertPerformanceGeneration,
	assertReplayBuildIdentity,
} from "./performance-validation.ts"
import { assertReplayRuntimeIdentity } from "../../apps/vscode-e2e/src/heap/runtimeIdentity.ts"
it("accepts and rejects revision, generation, build, and runtime identity inputs", () => {
	assert.doesNotThrow(() => assertOverheadRevisions("overhead", { base: "same", candidate: "same" }))
	for (const value of [{ base: "a", candidate: "b" }, {}, null, { base: 0, candidate: 0 }])
		assert.throws(() => assertOverheadRevisions("overhead", value))
	assert.doesNotThrow(() => assertOverheadRevisions("regression", { base: "a", candidate: "b" }))
	assert.doesNotThrow(() => assertPerformanceGeneration("generation\n", "generation"))
	assert.throws(() => assertPerformanceGeneration("different", "generation"))
	const bytes = "manifest"
	const identity = createHash("sha256").update(bytes).digest("hex")
	assert.doesNotThrow(() => assertReplayBuildIdentity([{ buildIdentity: identity }], bytes))
	assert.throws(() => assertReplayBuildIdentity([{ buildIdentity: identity }], "changed"))
	assert.doesNotThrow(() => assertReplayRuntimeIdentity("runtime-a", "runtime-a"))
	assert.throws(() => assertReplayRuntimeIdentity("runtime-a", "runtime-b"))
	assert.throws(() => assertReplayRuntimeIdentity("", ""))
})
