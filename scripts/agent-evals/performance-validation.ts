import { createHash } from "node:crypto"

export function assertOverheadRevisions(purpose: "overhead" | "regression", provenance: unknown): void {
	if (purpose !== "overhead") return
	if (
		typeof provenance !== "object" ||
		provenance === null ||
		!("base" in provenance) ||
		!("candidate" in provenance) ||
		typeof provenance.base !== "string" ||
		!provenance.base ||
		provenance.base !== provenance.candidate
	)
		throw new Error("Overhead calibration requires identical revisions")
}
export function assertPerformanceGeneration(completion: string, generation: string): void {
	if (!generation || completion.trim() !== generation) throw new Error("Incomplete performance generation")
}
export function assertReplayBuildIdentity(rows: readonly { buildIdentity: string }[], bytes: string): void {
	const identity = createHash("sha256").update(bytes).digest("hex")
	if (rows.some((row) => row.buildIdentity !== identity)) throw new Error("Replay build identity changed")
}
