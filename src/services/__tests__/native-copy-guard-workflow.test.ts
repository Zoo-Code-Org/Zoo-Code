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
	const measurement = workflow.jobs["native-copy-guard"]!
	it("lets both platform measurements finish independently", () => {
		expect(measurement.strategy?.["fail-fast"]).toBe(false)
		expect(measurement.strategy?.matrix?.os).toEqual(["ubuntu-latest", "windows-latest"])
		expect(measurement.needs).toBeUndefined()
		for (const [name, job] of Object.entries(workflow.jobs)) {
			if (name === "native-copy-guard") continue
			const dependencies = typeof job.needs === "string" ? [job.needs] : job.needs
			expect(dependencies ?? []).not.toContain("native-copy-guard")
		}
		expect(workflow.jobs["unit-test"]!.steps.some((step) => step.run?.includes("test:native-guard-cost"))).toBe(
			false,
		)
	})
	it("keeps measurement failures visible", () => {
		expect(measurement["continue-on-error"]).not.toBe(true)
		const measure = measurement.steps.find((step) => step.run?.includes("test:native-guard-cost"))
		expect(measure).toBeDefined()
		expect(measure?.["continue-on-error"]).not.toBe(true)
	})
	it("uploads available reports after a failed measurement", () => {
		expect(measurement.steps.find((step) => step.name === "Upload the destination guard report")?.if).toBe(
			"always()",
		)
	})
})
