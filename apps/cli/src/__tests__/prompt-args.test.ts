import path from "path"
import { spawnSync } from "child_process"
import { fileURLToPath } from "url"

const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function runCli(args: string[]) {
	return spawnSync("pnpm", ["exec", "tsx", "src/index.ts", ...args], {
		cwd: cliRoot,
		encoding: "utf8",
		env: { ...process.env, OPENROUTER_API_KEY: "" },
		timeout: 60_000,
	})
}

describe("arguments after the prompt", () => {
	it.each([
		[["Refactor utils.ts", "--require-approval", "-w", "/tmp"], "--require-approval -w /tmp"],
		[["Refactor", "utils.ts"], "utils.ts"],
	])("rejects %j and names the ignored arguments", (args, ignored) => {
		const result = runCli(args)

		expect(result.status).toBe(1)
		expect(result.stderr).toContain("put options before the prompt")
		expect(result.stderr).toContain(`Ignored: ${ignored}`)
	})

	it("accepts options before the prompt", () => {
		const result = runCli(["--require-approval", "--print", "--provider", "not-a-provider", "Refactor utils.ts"])

		expect(result.stderr).not.toContain("put options before the prompt")
		expect(result.stderr).toContain("Invalid provider: not-a-provider")
	})
})
