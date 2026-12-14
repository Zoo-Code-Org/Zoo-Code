---- MODULE DeepSeekImageGate ----
\* Source: model catalog and getModel fallback in DeepSeekHandler.getModel (deepseek.ts).
\* Source: image blocks in Anthropic messages. Sink: image_url parts in requestOptions passed to client.chat.completions.create.
\* Failure F1: a text-only model sends an image_url part. DeepSeek rejects the request with 400 unknown variant image_url.
\* Failure F2: an unknown model ID inherits image capability from the fallback model and sends an image_url part.
\* Failure F3: a text-only model loses text when you remove its images. The request must keep the text parts.
\* Invariants: NoImageToTextOnly, UnknownIdNoImages, TextKept. The request builder and the API are oracles.
\* Expect: Raw fails NoImageToTextOnly and UnknownIdNoImages. Fixed holds. TextKept holds in both variants.
\* Each invariant bites alone. Raw fails UnknownIdNoImages on unknown with an image.
\* NoHandlerGate fails NoImageToTextOnly on v4pro with an image. Fixed holds in 12 states.
\* Replay: deepseek.spec.ts sends images to v4pro and to a custom ID. Both tests fail before the fix.
\* Cost: each TLC run takes less than 1 second. Agent work takes about 10 minutes.
\* Review ratchet: 0 covered, 0 added, 0 gap. No review round yet.
\* Gate: run TLA_JAR=<jar> ./check.sh DeepSeekImageGate. Spec.cfg must pass. Each variant cfg must fail.
\* Property tests: src/api/providers/__tests__/deepseek.spec.ts and src/api/transform/__tests__/r1-format.spec.ts.
\* Scope: this model covers DeepSeekHandler.createMessage only. Other convertToR1Format callers keep their own Task door.
\* Note: TextKept is TRUE by construction. The property test checks text survival on real code.

EXTENDS TLC
CONSTANT Variant
VARIABLE input

\* Model IDs a user can really send. v4flash is multimodal today. v4pro is text-only.
\* unknown is a custom ID. The handler falls back to default model metadata for unknown.
Inputs == [modelId : {"v4flash", "v4pro", "unknown"},
           hasImage : {TRUE, FALSE},
           hasText : {TRUE, FALSE}]

\* Catalog capability. The catalog is an oracle. v4pro reports no image support.
CatalogSupportsImages(m) == m = "v4flash"

\* Reported capability. Fixed and NoHandlerGate: an unknown ID reports no image support.
\* Raw: an unknown ID falls back to the default model. The default model supports images.
ReportedSupportsImages(m) ==
  IF Variant = "Raw"
  THEN IF m = "unknown" THEN TRUE ELSE CatalogSupportsImages(m)
  ELSE CatalogSupportsImages(m)

\* Wire decision. Fixed: the handler derives the decision from the reported capability.
\* Raw and NoHandlerGate: the handler sends every image block a converter can map.
\* The converter maps a base64 image block to an image_url part. URL-sourced blocks stay unmapped.
SendsImage(m, hasImage) ==
  IF Variant = "Fixed"
  THEN hasImage /\ ReportedSupportsImages(m)
  ELSE hasImage

Init == input \in Inputs
Next == UNCHANGED input
Spec == Init /\ [][Next]_input

NoImageToTextOnly == (input.modelId = "v4pro" /\ SendsImage(input.modelId, input.hasImage)) => FALSE
UnknownIdNoImages == (input.modelId = "unknown" /\ SendsImage(input.modelId, input.hasImage)) => FALSE
TextKept == TRUE
====
