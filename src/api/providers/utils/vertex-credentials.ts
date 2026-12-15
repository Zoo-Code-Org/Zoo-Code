import type { JWTInput } from "google-auth-library"
import { z } from "zod"

import { looksLikeFilePath } from "@roo-code/types"

// GoogleAuth uses the credential type to select its authentication mechanism.
// Allow only service-account fields consumed by its JWT client.
const serviceAccountCredentialsSchema = z.object({
	type: z.literal("service_account"),
	client_email: z.string().trim().min(1),
	private_key: z.string().min(1),
	private_key_id: z.string().optional(),
	project_id: z.string().optional(),
	quota_project_id: z.string().optional(),
	universe_domain: z.string().optional(),
})

// Detects when the "Google Cloud Credentials" field has received a filesystem
// path instead of the raw JSON contents of a service-account key file. Users
// often confuse this with GOOGLE_APPLICATION_CREDENTIALS (which IS a path),
// and the sibling "Google Cloud Key File Path" field is where a path belongs.
// Returns only validated service-account credentials. Otherwise the caller
// can fall back to its configured key file or default authentication.
//
// The path-shape predicate is shared with the webview UI warning via
// @roo-code/types/looksLikeFilePath so both surfaces stay in agreement.
export function parseVertexJsonCredentials(value: string | undefined): JWTInput | undefined {
	const trimmed = value?.trim()
	if (!trimmed) {
		return undefined
	}

	if (looksLikeFilePath(trimmed)) {
		// Intentionally static — the user's actual value is not interpolated
		// into the warning so usernames and directory names don't leak into
		// extension logs. The message still identifies the correct field and
		// the env var fallback.
		console.warn(
			"[Vertex] The 'Google Cloud Credentials' field appears to contain a file path, " +
				"but this field expects the raw JSON contents of a service-account key file. " +
				"If you have a path to the credentials file, paste it into the 'Google Cloud Key File Path' field instead, " +
				"or leave both fields empty and use the GOOGLE_APPLICATION_CREDENTIALS environment variable.",
		)
		return undefined
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(trimmed)
	} catch {
		// A JSON parsing error can include parts of the credential input.
		console.error("Error parsing JSON (Vertex credentials):")
		return undefined
	}

	const result = serviceAccountCredentialsSchema.safeParse(parsed)
	if (!result.success) {
		console.warn(
			"[Vertex] The 'Google Cloud Credentials' field requires service account JSON with a client email and private key.",
		)
		return undefined
	}

	return result.data
}
