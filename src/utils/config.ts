export type InjectableConfigType =
	| string
	| {
			[key: string]:
				| undefined
				| null
				| boolean
				| number
				| InjectableConfigType
				| Array<undefined | null | boolean | number | InjectableConfigType>
	  }

/**
 * Deeply injects environment variables into a configuration object/string/json
 *
 * Uses VSCode env:name pattern: https://code.visualstudio.com/docs/reference/variables-reference#_environment-variables
 *
 * Does not mutate original object
 *
 * @internal
 */
export async function injectEnv<C extends InjectableConfigType>(config: C, notFoundValue = "") {
	return injectVariables(config, { env: process.env }, notFoundValue)
}

/**
 * Deeply injects variables into a configuration object/string/json
 *
 * Uses VSCode's variables reference pattern: https://code.visualstudio.com/docs/reference/variables-reference#_environment-variables
 *
 * Substitutes only in string values. Object keys are left unchanged.
 * Does not mutate original object.
 *
 * There is a special handling for a nested (record-type) variables, where it is replaced by `propNotFoundValue` (if available) if the root key exists but the nested key does not.
 *
 * Matched keys that have `null` | `undefined` values are treated as not found.
 */
export async function injectVariables<C extends InjectableConfigType>(
	config: C,
	variables: Record<string, undefined | null | string | Record<string, undefined | null | string>>,
	propNotFoundValue?: string,
) {
	const entries = Object.entries(variables)
	function substitute(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(substitute)
		if (value !== null && typeof value === "object") {
			return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry)]))
		}
		if (typeof value !== "string") return value

		let valueString = value
		for (const [key, value] of entries) {
			if (value == null) continue

			if (typeof value === "string") {
				// Normalize paths to forward slashes for cross-platform compatibility
				valueString = valueString.replace(new RegExp(`\\$\\{${key}\\}`, "g"), () => value.toPosix())
			} else {
				// Handle nested variables (e.g., ${env:VAR_NAME})
				valueString = valueString.replace(new RegExp(`\\$\\{${key}:([\\w]+)\\}`, "g"), (match, name) => {
					const nestedValue = value[name]

					if (nestedValue == null) {
						console.warn(`[injectVariables] variable "${name}" referenced but not found in "${key}"`)
						return propNotFoundValue ?? match
					}

					// Normalize paths for string values
					return typeof nestedValue === "string" ? nestedValue.toPosix() : nestedValue
				})
			}
		}
		return valueString
	}

	return substitute(config) as C extends string ? string : C
}
