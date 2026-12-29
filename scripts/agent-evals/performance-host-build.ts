import { build, type BuildOptions } from "esbuild"
import { fileURLToPath } from "node:url"

export async function buildPerformanceCollector(
	outfile: string,
	builder: (options: BuildOptions) => Promise<unknown> = build,
): Promise<string | undefined> {
	try {
		await builder({
			entryPoints: [fileURLToPath(new URL("./performance-host.ts", import.meta.url))],
			outfile,
			bundle: true,
			platform: "node",
			format: "cjs",
			external: ["vscode"],
		})
		return outfile
	} catch {
		console.warn("Performance collector build failed; correctness evaluation will continue")
		return undefined
	}
}
