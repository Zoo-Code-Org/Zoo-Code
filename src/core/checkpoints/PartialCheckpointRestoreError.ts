export class PartialCheckpointRestoreError extends Error {
	constructor(cause: unknown) {
		super("The workspace was restored, but the task history could not be saved.", { cause })
		this.name = "PartialCheckpointRestoreError"
	}
}
