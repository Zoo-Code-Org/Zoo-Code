import { build } from "esbuild"
import { fileURLToPath } from "node:url"

// Compile the shared atomic writer for CommonJS extension-host test modules.
await build({
	entryPoints: [fileURLToPath(new URL("../src/utils/safeWriteJson.ts", import.meta.url))],
	outfile: fileURLToPath(new URL("../src/dist/eval-safe-json.cjs", import.meta.url)),
	bundle: true,
	platform: "node",
	format: "cjs",
})
