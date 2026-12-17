import { Profiler, type ReactNode } from "react"

declare global {
	interface Window {
		__zooEvaluationRender?: { commits: number; durationMs: number }
	}
}

// Evaluation builds opt in. Normal production builds do not collect render timings.
export function evaluationProfiler(children: ReactNode): ReactNode {
	if (import.meta.env.VITE_EVAL_PROFILE !== "1") return children
	return (
		<Profiler
			id="evaluation"
			onRender={(_id, _phase, duration) => {
				const previous = window.__zooEvaluationRender ?? { commits: 0, durationMs: 0 }
				window.__zooEvaluationRender = {
					commits: previous.commits + 1,
					durationMs: previous.durationMs + duration,
				}
			}}>
			{children}
		</Profiler>
	)
}
