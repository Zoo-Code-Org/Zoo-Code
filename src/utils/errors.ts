export class OrganizationAllowListViolationError extends Error {
	constructor(message: string) {
		super(message)
	}
}

export class ZooGatewaySessionChangedError extends Error {}

/** The task was not opened, because the user opened another one meanwhile. */
export class TaskSupersededError extends Error {
	constructor() {
		super("Another task was opened")
	}
}
