import { CommanderError } from "commander"

import { run } from "@/commands/index.js"
import { createProgram } from "@/program.js"

vi.mock("@/commands/index.js", () => ({
	run: vi.fn(),
	logout: vi.fn(),
	status: vi.fn(),
	listCommands: vi.fn(),
	listModes: vi.fn(),
	listModels: vi.fn(),
	listSessions: vi.fn(),
	upgrade: vi.fn(),
}))

function parse(args: string[]) {
	let stderr = ""
	const program = createProgram()
		.exitOverride()
		.configureOutput({ writeErr: (text) => (stderr += text) })

	try {
		program.parse(args, { from: "user" })
	} catch (error) {
		if (!(error instanceof CommanderError)) throw error
		return { error, stderr }
	}
	return { error: undefined, stderr }
}

describe("arguments after the prompt", () => {
	beforeEach(() => {
		vi.mocked(run).mockReset()
	})

	it.each([
		[["Refactor utils.ts", "--require-approval", "-w", "/tmp"], "--require-approval -w /tmp"],
		[["Refactor", "utils.ts"], "utils.ts"],
	])("rejects %j and names the ignored arguments", (args, ignored) => {
		const { error, stderr } = parse(args)

		expect(error?.code).toBe("commander.excessArguments")
		expect(error?.exitCode).toBe(1)
		expect(stderr).toContain(
			`put options before the prompt, and quote a prompt that has spaces. Ignored: ${ignored}`,
		)
		expect(run).not.toHaveBeenCalled()
	})

	it("reads options that come before the prompt", () => {
		const { error } = parse(["--require-approval", "-w", "/tmp", "Refactor utils.ts"])

		expect(error).toBeUndefined()
		expect(run).toHaveBeenCalledWith(
			"Refactor utils.ts",
			expect.objectContaining({ requireApproval: true, workspace: "/tmp" }),
		)
	})

	it.each([[[]], [["--", "--literal prompt"]]])("accepts %j", (args) => {
		const { error } = parse(args)

		expect(error).toBeUndefined()
		expect(run).toHaveBeenCalledWith(args[1], expect.any(Object))
	})
})
