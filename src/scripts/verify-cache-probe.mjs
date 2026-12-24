import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import process from "node:process"
import { mock, test } from "node:test"
import { stashCommit, turboGraph } from "./cache-probe.mjs"

test("Turbo graph accepts output above 1 MiB and rejects child failures", () => {
	const spawn = childProcess.spawnSync
	for (const exitCode of [0, 1]) {
		const script = `process.stdout.write(JSON.stringify({tasks: [], padding: "x".repeat(2 * 1024 * 1024)}), () => process.exit(${exitCode}))`
		const mocked = mock.method(childProcess, "spawnSync", (_command, _args, options) =>
			spawn(process.execPath, ["-e", script], { ...options, timeout: 10_000 }),
		)
		syncBuiltinESMExports()
		try {
			if (exitCode === 0) {
				const graph = turboGraph(process.cwd(), [])
				assert.deepEqual(graph.tasks, [])
				assert.equal(graph.padding.length, 2 * 1024 * 1024)
			} else {
				assert.throws(() => turboGraph(process.cwd(), []))
			}
		} finally {
			mocked.mock.restore()
			syncBuiltinESMExports()
		}
	}
})

test("stash commit probe rejects git failures and keeps the clean-tree fallback", () => {
	const cleanTree = () => ({ status: 0, stdout: "" })
	const dirtyTree = () => ({ status: 0, stdout: " M src/utils/path.ts\n" })
	const brokenTree = () => ({ status: 128, stdout: "", stderr: "fatal: unable to read the index" })
	const failures = [
		{ status: 128, stdout: "", stderr: "fatal: not a git repository", message: "fatal: not a git repository" },
		{ status: 2, stdout: "", stderr: "", message: "git exited with status 2" },
		{ status: 1, error: new Error("spawn failed"), stdout: "", stderr: "", message: "spawn failed" },
		{ status: 1, stdout: "", stderr: "stderr failure", message: "stderr failure" },
		{ status: null, error: new Error("spawn git ENOENT"), message: "spawn git ENOENT" },
		{ status: 1, signal: "SIGTERM", stdout: "", stderr: "", message: "SIGTERM" },
		{ status: 1, stdout: "unexpected output", stderr: "", message: "unexpected output" },
	]

	assert.equal(stashCommit({ status: 0, stdout: "0f53a1c\n" }, cleanTree), "0f53a1c")
	assert.equal(stashCommit({ status: 0, stdout: "\n" }, cleanTree), "HEAD")
	assert.equal(stashCommit({ status: 1, stdout: "", stderr: "" }, cleanTree), "HEAD")
	for (const result of failures) {
		assert.throws(() => stashCommit(result, cleanTree), { message: result.message })
	}
	assert.throws(
		() => stashCommit({ status: 1, stdout: "", stderr: "" }, dirtyTree),
		/git status reports tracked changes/,
	)
	assert.throws(
		() => stashCommit({ status: 1, stdout: "", stderr: "" }, brokenTree),
		/fatal: unable to read the index/,
	)
})
