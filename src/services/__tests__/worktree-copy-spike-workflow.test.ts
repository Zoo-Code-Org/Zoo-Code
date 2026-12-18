import fs from "node:fs"
import { parse } from "yaml"

interface Job {
	needs?: unknown
	"continue-on-error"?: boolean
	strategy?: { "fail-fast"?: boolean; matrix?: { os?: string[] } }
	steps: { name?: string; run?: string; if?: string; "continue-on-error"?: boolean }[]
}

const workflow: { jobs: Record<string, Job> } = parse(
	fs.readFileSync(new URL("../../../.github/workflows/code-qa.yml", import.meta.url), "utf8"),
)

describe("copy measurement failure isolation", () => {
	const spike = workflow.jobs["copy-engine-spike"]!
	it("lets both platform measurements finish independently", () => {
		expect(spike.strategy?.["fail-fast"]).toBe(false)
		expect(spike.strategy?.matrix?.os).toEqual(["ubuntu-latest", "windows-latest"])
		expect(spike.needs).toBeUndefined()
		for (const [name, job] of Object.entries(workflow.jobs)) {
			if (name === "copy-engine-spike") continue
			const dependencies = typeof job.needs === "string" ? [job.needs] : job.needs
			expect(dependencies ?? []).not.toContain("copy-engine-spike")
		}
		expect(workflow.jobs["unit-test"]!.steps.some((step) => step.run?.includes("test:copy-spike"))).toBe(false)
	})
	it("keeps measurement failures visible", () => {
		expect(spike["continue-on-error"]).not.toBe(true)
		const measure = spike.steps.find((step) => step.run?.includes("test:copy-spike"))
		expect(measure).toBeDefined()
		expect(measure?.["continue-on-error"]).not.toBe(true)
	})
	it("uploads available reports after a failed measurement", () => {
		expect(spike.steps.find((step) => step.name === "Upload copy engine spike report")?.if).toBe("always()")
	})
})
