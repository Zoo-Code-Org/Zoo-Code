/**
 * ${secret:NAME} reference support for MCP server configuration.
 *
 * Users reference named secrets in MCP server `env` values with the form
 * `${secret:NAME}`. The references resolve at server spawn time from the
 * extension's secret storage (SecretStorageService). Resolved values flow
 * only into the env of the spawned MCP process — never into the serialized
 * config kept on the connection, logs, or error messages.
 *
 * Follows the `${env:VAR}` pattern from src/utils/config.ts (injectVariables).
 */

/** Pattern for a `${secret:NAME}` reference. Names use the same `[\w]+` charset as `${env:VAR}`. */
const SECRET_REF_PATTERN = /\$\{secret:([\w]+)\}/g

/** True when the value contains at least one `${secret:NAME}` reference. */
export function hasSecretRefs(value: string): boolean {
	// A shared /g regex keeps lastIndex state; reset it on every use.
	SECRET_REF_PATTERN.lastIndex = 0
	return SECRET_REF_PATTERN.test(value)
}

/** Returns every `${secret:NAME}` name referenced by the value, in order. */
export function extractSecretNames(value: string): string[] {
	SECRET_REF_PATTERN.lastIndex = 0
	const names: string[] = []
	for (const match of value.matchAll(SECRET_REF_PATTERN)) {
		names.push(match[1])
	}
	return names
}

/** Error for a `${secret:NAME}` reference whose secret is not in storage. The text names the reference, never a value. */
export class MissingSecretError extends Error {
	constructor(
		public readonly secretName: string,
		public readonly serverName: string,
	) {
		super(
			`MCP server "${serverName}" references secret "${secretName}" via \${secret:${secretName}}, but that secret is not set in secret storage. Add the secret before connecting.`,
		)
		this.name = "MissingSecretError"
	}
}

/** Error for a stored secret value that the spawn environment cannot carry. The text names the reference, never a value. */
export class InvalidSecretError extends Error {
	constructor(
		public readonly secretName: string,
		public readonly serverName: string,
	) {
		super(
			`MCP server "${serverName}" references secret "${secretName}" via \${secret:${secretName}}, but the stored value cannot be placed in the process environment (it contains a NUL character). Replace the secret value before connecting.`,
		)
		this.name = "InvalidSecretError"
	}
}

/** Returns true when a value contains a NUL character. `spawn` rejects such values. Node prints the rejected value in the spawn error. The resolver rejects the value first, so no secret reaches the spawn error text. */
function containsNul(value: string): boolean {
	return value.includes("\0")
}

/** Resolves every `${secret:NAME}` reference in an env map. Missing references throw MissingSecretError and values with a NUL character throw InvalidSecretError. Resolved values are never re-resolved. */
export async function resolveSecretRefsInEnv(
	env: Record<string, string>,
	getSecret: (name: string) => Promise<string | undefined>,
	context: { serverName: string },
): Promise<Record<string, string>> {
	const resolved: Record<string, string> = {}
	for (const [key, value] of Object.entries(env)) {
		if (!hasSecretRefs(value)) {
			resolved[key] = value
			continue
		}

		const values = new Map<string, string>()
		for (const name of extractSecretNames(value)) {
			if (values.has(name)) continue
			const stored = await getSecret(name)
			if (stored === undefined) {
				throw new MissingSecretError(name, context.serverName)
			}
			if (containsNul(stored)) {
				throw new InvalidSecretError(name, context.serverName)
			}
			values.set(name, stored)
		}

		resolved[key] = spliceSecretRefs(value, values)
	}
	return resolved
}

/** Replaces each `${secret:NAME}` in the value with its resolved value. Callers must resolve every name first. */
function spliceSecretRefs(value: string, values: Map<string, string>): string {
	SECRET_REF_PATTERN.lastIndex = 0
	const parts: string[] = []
	let cursor = 0
	for (const match of value.matchAll(SECRET_REF_PATTERN)) {
		const start = match.index ?? 0
		parts.push(value.slice(cursor, start), values.get(match[1]) as string)
		cursor = start + match[0].length
	}
	parts.push(value.slice(cursor))
	return parts.join("")
}
