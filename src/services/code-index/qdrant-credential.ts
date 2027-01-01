/** Only release a saved key for the URL supplied with it. The key and URL are one secret record. */
export function readQdrantApiKey(credential: string | undefined, url: string | undefined): string | undefined {
	const destination = url?.trim()
	if (!credential || !destination) {
		return undefined
	}

	try {
		const record: unknown = JSON.parse(credential)
		if (
			record &&
			typeof record === "object" &&
			"url" in record &&
			record.url === destination &&
			"apiKey" in record &&
			typeof record.apiKey === "string"
		) {
			return record.apiKey || undefined
		}
	} catch {
		// An invalid record cannot approve a destination.
	}

	return undefined
}
