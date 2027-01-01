/**
 * Error thrown when a request is stopped because the user explicitly selected
 * a model ID that the provider's model registry cannot resolve. The request is
 * not sent: a silent fallback to the provider's default model would make later
 * provider errors point at a model the user never selected. The message omits
 * the fallback ID because Zoo Code did not use it.
 */
export class UnresolvedModelIdError extends Error {
	constructor(providerName: string, requestedModelId: string) {
		super(
			`${providerName}: the selected model "${requestedModelId}" is not in the model list. ` +
				"No request was sent. Select a model from the dropdown or correct the model ID.",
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
export function assertModelResolved(providerName: string, requestedModelId: string | undefined, models: object): void {
	if (!requestedModelId || Object.hasOwn(models, requestedModelId)) {
		return
	}
	throw new UnresolvedModelIdError(providerName, requestedModelId)
}
