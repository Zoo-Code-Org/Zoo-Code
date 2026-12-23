import { resolveLiteLLMRequestMaxTokens } from "../litellm-max-tokens"

const cases = [
	// A positive override below the window wins over the fetched metadata.
	{ override: 16_384, fetched: 1_048_576, window: 1_048_576, expected: 16_384 },
	{ override: 16_384, fetched: 8_192, window: 200_000, expected: 16_384 },
	// The mirror case: the proxy reports output equal to the window, so no
	// cap is sent when the user does not override it.
	{ override: undefined, fetched: 1_048_576, window: 1_048_576, expected: undefined },
	// An override at or above the window is dropped: prompt plus output
	// would exceed the window, so the request carries no cap.
	{ override: 1_048_576, fetched: 8_192, window: 1_048_576, expected: undefined },
	{ override: 2_000_000, fetched: 8_192, window: 1_048_576, expected: undefined },
	// A fetched limit below the window passes through unchanged.
	{ override: undefined, fetched: 8_192, window: 200_000, expected: 8_192 },
	{ override: undefined, fetched: 16_384, window: 32_768, expected: 16_384 },
	// Non-positive values resolve to no cap.
	{ override: undefined, fetched: 0, window: 200_000, expected: undefined },
	{ override: undefined, fetched: -1, window: 200_000, expected: undefined },
	{ override: 0, fetched: 8_192, window: 200_000, expected: 8_192 },
	{ override: -5, fetched: 8_192, window: 200_000, expected: 8_192 },
	// A zero window imposes no constraint.
	{ override: undefined, fetched: 8_192, window: 0, expected: 8_192 },
]

it.each(cases)("resolves the LiteLLM output cap: %j", ({ override, fetched, window, expected }) => {
	expect(
		resolveLiteLLMRequestMaxTokens({ modelMaxTokens: override }, { maxTokens: fetched, contextWindow: window }),
	).toBe(expected)
})
