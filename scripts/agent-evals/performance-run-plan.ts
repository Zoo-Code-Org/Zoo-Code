import path from "node:path"

export function performanceRunOptions(env: NodeJS.ProcessEnv) {
	const out = env.HEAP_BENCHMARK_DIR
	const purpose: "overhead" | "regression" = env.PERF_MEASURE_OVERHEAD === "1" ? "overhead" : "regression"
	const repetitions = Number(env.HEAP_REPEATS ?? 5)
	if (!out || !Number.isSafeInteger(repetitions) || repetitions < 2 || repetitions > 100)
		throw new Error("Set HEAP_BENCHMARK_DIR and HEAP_REPEATS from 2 to 100")
	return { out, purpose, repetitions }
}

export function performanceRunEnvironment(
	out: string,
	purpose: "overhead" | "regression",
	index: number,
	generation: string,
	env: NodeJS.ProcessEnv,
) {
	return (index % 2 ? ["candidate", "base"] : ["base", "candidate"]).map((variant) => ({
		variant,
		environment: [
			`HEAP_BENCHMARK_DIR=${path.resolve(out)}`,
			"HEAP_REPEATS=1",
			`ZOO_PERFORMANCE_SAMPLING=${purpose === "overhead" && variant === "base" ? "0" : "1"}`,
			`HEAP_REPEAT_OFFSET=${index}`,
			`HEAP_PERFORMANCE_GENERATION=${generation}`,
			`HEAP_RUN_GROUP=${index}-${variant}`,
			...(["DISPLAY", "XAUTHORITY", "HEAP_VSCODE_EXECUTABLE"] as const).flatMap((key) =>
				env[key] ? [`${key}=${env[key]}`] : [],
			),
		],
	}))
}
