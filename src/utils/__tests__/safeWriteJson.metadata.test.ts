import * as fs from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import { safeWriteJson, SKIP_JSON_WRITE } from "../safeWriteJson"

// Invariants: JsonWriteMetadata.KeepMode, KeepLink, and SkipUnchanged.
it
	.skipIf(process.platform === "win32")
	.each([0o600, 0o640, 0o644].flatMap((mode) => [false, true].map((linked) => ({ mode, linked }))))(
	"keeps mode $mode with symlink $linked",
	async ({ mode, linked }) => {
		const directory = await fs.mkdtemp(join(tmpdir(), "json-metadata-"))
		try {
			const target = join(directory, "target.json")
			const link = join(directory, "settings.json")
			await fs.writeFile(target, '{"old":true}')
			await fs.chmod(target, mode)
			if (linked) await fs.symlink("target.json", link)
			await safeWriteJson(linked ? link : target, { saved: true })
			if (linked) expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
			expect((await fs.stat(target)).mode & 0o777).toBe(mode)
			expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ saved: true })
		} finally {
			await fs.rm(directory, { recursive: true, force: true })
		}
	},
)

it("skips an unchanged merge without replacing the file", async () => {
	const directory = await fs.mkdtemp(join(tmpdir(), "json-noop-"))
	try {
		const target = join(directory, "settings.json")
		await fs.writeFile(target, '{ "mcpServers": {} }')
		const before = await fs.stat(target)
		await safeWriteJson(target, {}, { merge: () => SKIP_JSON_WRITE })
		expect((await fs.stat(target)).ino).toBe(before.ino)
		expect(await fs.readFile(target, "utf8")).toBe('{ "mcpServers": {} }')
	} finally {
		await fs.rm(directory, { recursive: true, force: true })
	}
})
