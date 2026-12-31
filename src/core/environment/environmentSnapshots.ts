const snapshotKinds = ["current_environment", "workspace_snapshot"] as const
type EnvironmentSnapshotKind = (typeof snapshotKinds)[number]

export function formatEnvironmentBlock(
	kind: EnvironmentSnapshotKind | "environment_observations",
	text: string,
): string {
	// Older resume code removes every environment_details envelope. Keep
	// one-time observations outside it so a downgrade cannot drop them.
	if (kind === "environment_observations") return `<environment_observations>\n${text}\n</environment_observations>`
	return `<environment_details>\n<${kind}>\n${text}\n</${kind}>\n</environment_details>`
}

/** Legacy combined blocks may contain terminal output, so only match the dedicated snapshot wrappers. */
export function getEnvironmentSnapshotKind(text: unknown): EnvironmentSnapshotKind | undefined {
	if (typeof text !== "string") return undefined

	return snapshotKinds.find(
		(kind) =>
			text.startsWith(`<environment_details>\n<${kind}>\n`) &&
			text.endsWith(`\n</${kind}>\n</environment_details>`) &&
			// Coalesced wrappers may surround user prose or earlier tool output.
			text.indexOf("</environment_details>") === text.length - "</environment_details>".length,
	)
}
