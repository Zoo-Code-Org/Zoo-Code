import path from "path"
import { createRequire } from "module"

// The build bundles the repository writer without changing the test compiler root.
const writer = createRequire(__filename)(path.resolve(__dirname, "../../../../src/dist/eval-safe-json.cjs")) as {
	safeWriteJson(file: string, data: unknown): Promise<void>
}
export const safeWriteJson = writer.safeWriteJson
