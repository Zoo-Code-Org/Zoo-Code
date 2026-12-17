import { classifyCopyObservation } from "./fixtures/copy-spike-outcome.js"

describe("copy spike report invariants", () => {
	it.each(
		[false, true].flatMap((supported) =>
			[false, true].flatMap((outsideChanged) =>
				[false, true].flatMap((error) =>
					[false, true].map((complete) => ({ supported, outsideChanged, error, complete })),
				),
			),
		),
	)("never labels unsupported, outside-write, or failed evidence as copied: %j", (observation) => {
		const result = classifyCopyObservation(observation)
		if (!observation.supported) expect(result).toBe("unsupported")
		else if (observation.outsideChanged) expect(result).toBe("unsafe")
		else if (observation.error || !observation.complete) expect(result).toBe("error")
		else expect(result).toBe("copied")
	})
})
