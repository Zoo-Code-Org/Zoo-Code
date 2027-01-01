import fs from "fs/promises"
import os from "os"
import path from "path"

import { RooIgnoreController } from "../RooIgnoreController"

vi.mock("vscode", () => ({
	workspace: { createFileSystemWatcher: vi.fn() },
	RelativePattern: vi.fn(),
}))

describe("active .rooignore reload", () => {
	let cwd: string
	let controller: RooIgnoreController
	let policyPath: string

	beforeEach(async () => {
		cwd = await fs.mkdtemp(path.join(os.tmpdir(), "rooignore-reload-"))
		policyPath = path.join(cwd, ".rooignore")
		await fs.writeFile(policyPath, "secret.txt\n")
		controller = new RooIgnoreController(cwd, false)
		await controller.initialize()
		expect(controller.validateAccess("secret.txt")).toBe(false)
	})

	afterEach(async () => {
		await fs.rm(cwd, { recursive: true, force: true })
	})

	it("keeps prior rules when the policy becomes a broken link", async () => {
		await fs.rm(policyPath)
		await fs.symlink(
			path.join(cwd, "missing-policy"),
			policyPath,
			process.platform === "win32" ? "junction" : "file",
		)

		await controller.initialize()

		expect(controller.rooIgnoreContent).toBe("secret.txt\n")
		expect(controller.validateAccess("secret.txt")).toBe(false)
	})

	it("keeps prior rules when a policy read fails", async () => {
		await fs.rm(policyPath)
		await fs.mkdir(policyPath)

		await controller.initialize()

		expect(controller.rooIgnoreContent).toBe("secret.txt\n")
		expect(controller.validateAccess("secret.txt")).toBe(false)
	})

	it("clears both rules and content when the policy entry is deleted", async () => {
		await fs.rm(policyPath)

		await controller.initialize()

		expect(controller.rooIgnoreContent).toBeUndefined()
		expect(controller.validateAccess("secret.txt")).toBe(true)
	})

	it("replaces both rules and content after a successful reload", async () => {
		await fs.writeFile(policyPath, "other.txt\n")

		await controller.initialize()

		expect(controller.rooIgnoreContent).toBe("other.txt\n")
		expect(controller.validateAccess("secret.txt")).toBe(true)
		expect(controller.validateAccess("other.txt")).toBe(false)
	})

	it("publishes a newer policy while an older read is stalled", async () => {
		await fs.writeFile(policyPath, "old.txt\n")
		const oldPolicy = await RooIgnoreController.loadSnapshot(cwd)
		await fs.writeFile(policyPath, "secret.txt\n")
		const newPolicy = await RooIgnoreController.loadSnapshot(cwd)
		let signalStarted: () => void = () => undefined
		let releaseFirst: () => void = () => undefined
		const started = new Promise<void>((resolve) => (signalStarted = resolve))
		const gate = new Promise<void>((resolve) => (releaseFirst = resolve))
		const load = vi
			.spyOn(RooIgnoreController, "loadSnapshot")
			.mockImplementationOnce(async () => {
				signalStarted()
				await gate
				return oldPolicy
			})
			.mockResolvedValueOnce(newPolicy)
		try {
			const first = controller.initialize()
			await started
			const second = controller.initialize()
			const secondFinishedEarly = await Promise.race([
				second.then(() => true),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
			])
			expect(secondFinishedEarly).toBe(true)
			expect(controller.validateAccess("secret.txt")).toBe(false)
			releaseFirst()
			await Promise.all([first, second])
			expect(controller.validateAccess("secret.txt")).toBe(false)
		} finally {
			releaseFirst()
			load.mockRestore()
		}
	})

	it("publishes the first successful policy when a newer read stalls and fails", async () => {
		const firstPolicy = await RooIgnoreController.loadSnapshot(cwd)
		controller = new RooIgnoreController(cwd, false)
		let signalStarted: () => void = () => undefined
		let releaseFirst: () => void = () => undefined
		let rejectSecond: (error: Error) => void = () => undefined
		const started = new Promise<void>((resolve) => (signalStarted = resolve))
		const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve))
		const secondGate = new Promise<RooIgnoreController>((_, reject) => (rejectSecond = reject))
		const load = vi
			.spyOn(RooIgnoreController, "loadSnapshot")
			.mockImplementationOnce(async () => {
				await firstGate
				return firstPolicy
			})
			.mockImplementationOnce(async () => {
				signalStarted()
				return secondGate
			})
		const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {})
		try {
			const first = controller.initialize()
			const second = controller.initialize()
			await started
			releaseFirst()
			await first
			expect(controller.rooIgnoreContent).toBe("secret.txt\n")
			expect(controller.validateAccess("secret.txt")).toBe(false)
			rejectSecond(new Error("policy read failed"))
			await second
			expect(controller.validateAccess("secret.txt")).toBe(false)
		} finally {
			releaseFirst()
			rejectSecond(new Error("test cleanup"))
			consoleSpy.mockRestore()
			load.mockRestore()
		}
	})
})
