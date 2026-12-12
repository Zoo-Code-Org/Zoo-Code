/**
 * Error thrown when a request is stopped because the user explicitly selected
 * a model ID that the provider's model registry cannot resolve. The request is
 * not sent: a silent fallback to the provider's default model would make later
 * provider errors point at a model the user never selected.
 */
export class UnresolvedModelIdError extends Error {
	constructor(providerName: string, requestedModelId: string) {
		super(
			`${providerName}: the selected model "${requestedModelId}" is not in the model registry. ` +
				"No request was sent. Select a model from the provider's list, or update the model ID.",
		)
		this.name = "UnresolvedModelIdError"
		// Maintains proper prototype chain for instanceof checks
		Object.setPrototypeOf(this, UnresolvedModelIdError.prototype)
	}
}

/**
 * Stops a request when an explicitly selected model ID misses the provider's
 * model registry. No selection keeps the provider default, and a registered
 * selection resolves normally. Call it at request time, before anything is
 * sent, so no request leaves the client with a substituted model.
 */
export function assertModelResolved(
	providerName: string,
	requestedModelId: string | undefined,
	isRegistered: boolean,
): void {
	if (!requestedModelId || isRegistered) {
		return
	}
	throw new UnresolvedModelIdError(providerName, requestedModelId)
}
