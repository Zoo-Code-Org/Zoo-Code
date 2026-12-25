import { isValidElement } from "react"
import { evaluationProfiler } from "../evaluationProfiler"

describe("evaluationProfiler", () => {
	afterEach(() => {
		vi.unstubAllEnvs()
		delete window.__zooEvaluationRender
	})
	it("returns normal markup without instrumentation by default", () => {
		vi.stubEnv("VITE_EVAL_PROFILE", "0")
		const child = <div>content</div>
		expect(evaluationProfiler(child)).toBe(child)
		expect(window.__zooEvaluationRender).toBeUndefined()
	})
	it("records numeric render work only in an evaluation profiling build", () => {
		vi.stubEnv("VITE_EVAL_PROFILE", "1")
		const element = evaluationProfiler(<div>content</div>)
		if (!isValidElement<{ onRender(id: string, phase: string, duration: number): void }>(element))
			throw new Error("Profiler element is missing")
		element.props.onRender("evaluation", "mount", 4)
		element.props.onRender("evaluation", "update", 2)
		expect(window.__zooEvaluationRender).toEqual({ commits: 2, durationMs: 6 })
	})
})
