interface CopyObservation {
	supported: boolean
	outsideChanged: boolean
	error: boolean
	complete: boolean
}

/** Classify measured evidence. Unsupported observations can never be a pass. */
export function classifyCopyObservation(observation: CopyObservation) {
	if (!observation.supported) return "unsupported" as const
	if (observation.outsideChanged) return "unsafe" as const
	return observation.error || !observation.complete ? ("error" as const) : ("copied" as const)
}
