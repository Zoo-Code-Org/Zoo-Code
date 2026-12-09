// npx vitest run integrations/terminal/__tests__/processInfo.spec.ts

type ExecFileCallback = (error: Error | null, out: { stdout: string }) => void

vitest.mock("child_process", () => ({
	execFile: vitest.fn(
		(_file: string, _args: readonly string[], _options: Record<string, unknown>, callback: ExecFileCallback) => {
			callback(null, { stdout: "" })
		},
	),
}))

import { execFile } from "child_process"

import { getProcessArgs, isWrapperShellArgs } from "../processInfo"

describe("processInfo", () => {
	describe("getProcessArgs", () => {
		it("returns the trimmed command line", async () => {
			vi.mocked(execFile).mockImplementation(((
				_file: string,
				_args: readonly string[],
				_options: Record<string, unknown>,
				callback: ExecFileCallback,
			) => {
				callback(null, { stdout: "  /bin/bash -c sleep 5\n" })
			}) as unknown as typeof execFile)

			await expect(getProcessArgs(12345)).resolves.toBe("/bin/bash -c sleep 5")
		})

		it("returns undefined when the command line is empty", async () => {
			vi.mocked(execFile).mockImplementation(((
				_file: string,
				_args: readonly string[],
				_options: Record<string, unknown>,
				callback: ExecFileCallback,
			) => {
				callback(null, { stdout: "   " })
			}) as unknown as typeof execFile)

			await expect(getProcessArgs(12345)).resolves.toBeUndefined()
		})

		it("returns undefined when the ps lookup fails", async () => {
			vi.mocked(execFile).mockImplementation(((
				_file: string,
				_args: readonly string[],
				_options: Record<string, unknown>,
				callback: ExecFileCallback,
			) => {
				callback(new Error("spawn ps ENOENT"), { stdout: "" })
			}) as unknown as typeof execFile)

			await expect(getProcessArgs(12345)).resolves.toBeUndefined()
		})

		it("passes the pid and the args format to ps", async () => {
			await getProcessArgs(4242)

			expect(execFile).toHaveBeenCalledWith(
				"ps",
				["-p", "4242", "-o", "args="],
				expect.objectContaining({ timeout: 2_000 }),
				expect.any(Function),
			)
		})
	})

	describe("isWrapperShellArgs", () => {
		it.each([
			{
				args: "/bin/bash -c sleep 5 && echo done",
				shell: "/bin/bash",
				command: "sleep 5 && echo done",
				expected: true,
			},
			{ args: "bash -c sleep 5", shell: "/bin/bash", command: "sleep 5", expected: true },
			{ args: "/usr/bin/zsh -c node server.js", shell: "/bin/zsh", command: "node server.js", expected: true },
			{
				args: "/tmp/My Shell/bash -c sleep 3 && echo done",
				shell: "/tmp/My Shell/bash",
				command: "sleep 3 && echo done",
				expected: true,
			},
			{
				args: "/opt/real/bin/My Shell/bash -c sleep 3",
				shell: "/opt/My Shell/bash",
				command: "sleep 3",
				expected: true,
			},
			{
				args: "/bin/bash -c sleep 5 && echo done",
				shell: "/bin/bash",
				command: "exec /bin/bash -c 'sleep 5 && echo done'",
				expected: false,
			},
			{
				args: "/bin/bash -c sleep 4 && echo done",
				shell: "/bin/bash",
				command: "sleep 4 && echo done  ",
				expected: true,
			},
			{
				args: "/bin/bash -c sleep 4 echo done",
				shell: "/bin/bash",
				command: "sleep 4\necho done",
				expected: true,
			},
			{
				args: "/bin/bash -c sleep 2  echo done",
				shell: "/bin/bash",
				command: "sleep 2\n\necho done",
				expected: true,
			},
			{
				args: "/bin/bash -c sleep 2? echo done",
				shell: "/bin/bash",
				command: "sleep 2\r\necho done",
				expected: true,
			},
			{
				args: "/bin/bash -c tail?tab",
				shell: "/bin/bash",
				command: "tail	tab",
				expected: true,
			},
			{
				args: "/bin/bash -c sleep 2echo done",
				shell: "/bin/bash",
				command: "sleep 2\r\necho done",
				expected: false,
			},
			{
				args: "/bin/bash -c sleep 5  && echo done",
				shell: "/bin/bash",
				command: "sleep 5 && echo done",
				expected: false,
			},
			{ args: "node server.js", shell: "/bin/bash", command: "node server.js", expected: false },
			{ args: "", shell: "/bin/bash", command: "sleep 5", expected: false },
			{ args: "exec node server.js", shell: "/bin/bash", command: "exec node server.js", expected: false },
			{ args: "/bin/bash sleep 5", shell: "/bin/bash", command: "sleep 5", expected: false },
			{ args: "/bin/sh -c sleep 5", shell: "/bin/bash", command: "sleep 5", expected: false },
			{ args: "/tmp/My Shell/x -c sleep 3", shell: "/tmp/My Shell/bash", command: "sleep 3", expected: false },
			{ args: "/tmp/My Shell/bash -x sleep 3", shell: "/tmp/My Shell/bash", command: "sleep 3", expected: false },
			{
				args: "/opt/real/bin/My Shell/pwsh -c sleep 3",
				shell: "/opt/My Shell/bash",
				command: "sleep 3",
				expected: false,
			},
		])("detects the wrapper shape for $args", ({ args, shell, command, expected }) => {
			expect(isWrapperShellArgs(args, shell, command)).toBe(expected)
		})
	})
})
