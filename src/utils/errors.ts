export class OrganizationAllowListViolationError extends Error {
	constructor(message: string) {
		super(message)
	}
}

export class ZooGatewaySessionChangedError extends Error {}
