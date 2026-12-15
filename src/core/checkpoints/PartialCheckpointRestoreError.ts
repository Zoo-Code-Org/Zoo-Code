export class PartialCheckpointRestoreError extends Error {
	constructor(cause: unknown, phase: "workspace" | "history" = "history") {
		super(
			phase === "workspace"
				? "The checkpoint restore failed after changes to the workspace may have begun."
				: "The workspace was restored, but the task history could not be saved.",
			{ cause },
		)
		this.name = "PartialCheckpointRestoreError"
	}
}
