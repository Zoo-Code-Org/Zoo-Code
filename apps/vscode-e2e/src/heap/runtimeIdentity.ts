export function assertReplayRuntimeIdentity(seed: string, measured: string): void {
	if (!seed || seed !== measured) throw new Error("Replay runtime changed between seed and measurement")
}
