---- MODULE ImageBlockGate ----
\* Source: ReadFileTool.handleBinaryFile reads a visual file into an image block;
\* resolveImageMentions and the chat attach paths build the same block shape.
\* The executeNew and executeLegacy dispatch paths pick the read mode of a file.
\* Sink: OpenAiCodexHandler.formatFullConversation and convertToResponsesApiInput
\* turn a base64 image block into an input_image request item.
\* Failure 1: an image block with a media type outside the provider-safe set, or
\* a malformed base64 payload, is emitted as an input_image item.
\* Failure 2: the text metadata emitted for a filtered block carries the base64
\* payload or a remote URL.
\* Failure 3: a visual file whose extension maps outside the provider-safe set
\* skips the gate when the binary detector calls its ASCII markup text; the raw
\* file content comes back instead of the metadata note.
\* Failure 4: a content array with several image blocks loses every image after
\* the first - a formatter that stops after its first gate decision drops the
\* later images and their notices (PR #2854 round 2, spec.ts:380 thread).
\* Invariant SafeImagesOnly: an emitted image item has a safe media type and a
\* well-formed payload.
\* Invariant NoLeakInMetadata: a filtered block emits metadata that leaks nothing.
\* Invariant UnsafeVisualMetadataOnly: a read file with an unsafe visual media
\* type is dispatched to the metadata note, whatever the detector says.
\* Invariant EveryBlockGated: after a mixed-array pass, every block carries its
\* own gate decision, so no image is lost after the first one.
\* Scope: one block, one formatter decision, one file dispatch decision, plus
\* one mixed-array pass over interleaved blocks. The binary detector, payload
\* parsers, providers and the display path are oracles. Surrounding text parts
\* of a real content array stay outside the model; the unit test pins them.
\* URL sources stay skipped (pinned by existing tests).
\* Expect NoSafeFilter to fail SafeImagesOnly on base64 + image/x-icon + valid.
\* Expect LeakyMetadata to fail NoLeakInMetadata on base64 + image/x-icon.
\* Expect BinaryFirst to fail UnsafeVisualMetadataOnly on image/svg+xml + text.
\* Expect DropAfterFirst to fail EveryBlockGated on a mixed array with a
\* repeated safe block.
\* Ratchet (PR #2854 CR round 1, 2026-12-09): covered 2, added 1, gap 0.
\* Covered: the filtered-block metadata mandate (thread spec.ts:413) and the
\* metadata-only filter (Regression Evidence check) - Gate already expressed both.
\* Added: UnsafeVisualMetadataOnly + the DispatchOf stage, from the MIME gate
\* before binary dispatch thread on ReadFileTool.ts:357.
\* Ratchet (PR #2854 CR round 2, 2026-12-09): covered 0, added 1, gap 0.
\* Added: EveryBlockGated + the mixed-array pass + the DropAfterFirst sabotage,
\* from the mixed-image regression thread on responses-api-input.spec.ts:380.
\* The single-block model could not express a formatter that stops after its
\* first image. The invariant restates the gate contract, so a sabotaged
\* emitter cannot satisfy it through the same operator.
\* Cost: base 13920 distinct states; each sabotage run halts at its named
\* invariant (BinaryFirst 4441, DropAfterFirst 1947, LeakyMetadata 1972,
\* NoSafeFilter 1972 states explored), seconds each (2026-12-09).
EXTENDS Naturals, Sequences

VARIABLES file, dispatched, block, emission, formatted, blocks, emissions
vars == <<file, dispatched, block, emission, formatted, blocks, emissions>>

SourceTypes == {"base64", "url"}
MediaTypes == {"image/jpeg", "image/png", "image/gif", "image/webp", "image/x-icon", "image/svg+xml", "image/bmp", "image/tiff", "image/avif"}
PayloadShapes == {"valid", "malformed"}
Detected == {"binary", "text"}
\* The provider-safe image set from src/utils/imageMime.ts.
SafeSet == {"image/jpeg", "image/png", "image/gif", "image/webp"}
Blocks == [st: SourceTypes, mt: MediaTypes, shape: PayloadShapes]
Files == [mt: MediaTypes, detected: Detected]

\* Mixed arrays a user can really send: interleaved safe, unsupported and
\* malformed blocks with a repeated safe one (PR #2854 round 2, spec.ts:380).
SafeBlock == [st |-> "base64", mt |-> "image/png", shape |-> "valid"]
UnsupportedBlock == [st |-> "base64", mt |-> "image/svg+xml", shape |-> "valid"]
MalformedBlock == [st |-> "base64", mt |-> "image/png", shape |-> "malformed"]
MixedBlockSeqs == {
    <<SafeBlock, UnsupportedBlock, MalformedBlock, SafeBlock>>,
    <<MalformedBlock, SafeBlock, UnsupportedBlock, SafeBlock>>,
    <<UnsupportedBlock, MalformedBlock, SafeBlock, SafeBlock>>
}
\* The pre-pass placeholder. No gate decision has kind "none", so a pass that
\* ran can be told from one that did not by comparing against this value.
EmissionsNone == [i \in 1..Len(blocks) |-> [kind |-> "none", leaks |-> FALSE]]

\* The per-block formatter gate, stated once. The text branch never carries
\* payload bytes or a URL.
BlockGateOf(b) ==
    IF b.st = "base64" /\ b.mt \in SafeSet /\ b.shape = "valid"
    THEN [kind |-> "image", leaks |-> FALSE]
    ELSE IF b.st = "base64"
    THEN [kind |-> "text", leaks |-> FALSE]
    ELSE [kind |-> "skip", leaks |-> FALSE]

\* The single-block gate the sabotage cfgs override.
Gate == BlockGateOf(block)

\* The dispatch gate. The extension-mapped MIME type decides before the binary
\* detector: an unsupported visual file gets the metadata note either way.
DispatchOf(f) ==
    IF f.mt \notin SafeSet
    THEN [kind |-> "note"]
    ELSE IF f.detected = "binary"
    THEN [kind |-> "ingest"]
    ELSE [kind |-> "raw"]

Init == /\ file \in Files
        /\ dispatched = [kind |-> "none"]
        /\ block \in Blocks
        /\ emission = [kind |-> "none", leaks |-> FALSE]
        /\ formatted = FALSE
        /\ blocks \in MixedBlockSeqs
        /\ emissions = EmissionsNone

Dispatch == /\ dispatched' = DispatchOf(file)
            /\ IF DispatchOf(file).kind = "ingest"
               THEN block' = [st |-> "base64", mt |-> file.mt, shape |-> "valid"]
               ELSE UNCHANGED block
            /\ UNCHANGED <<emission, formatted, file, blocks, emissions>>

Emit == /\ emission' = Gate
        /\ formatted' = TRUE
        /\ UNCHANGED <<file, dispatched, block, blocks, emissions>>

\* The mixed-array pass: every block gets its own gate decision.
EmitAll == /\ emissions' = [i \in 1..Len(blocks) |-> BlockGateOf(blocks[i])]
           /\ formatted' = TRUE
           /\ UNCHANGED <<file, dispatched, block, emission, blocks>>

Next == Dispatch \/ Emit \/ EmitAll

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ file \in Files
    /\ dispatched.kind \in {"none", "note", "raw", "ingest"}
    /\ block \in Blocks
    /\ emission.kind \in {"none", "image", "text", "skip"}
    /\ emission.leaks \in BOOLEAN
    /\ formatted \in BOOLEAN
    /\ blocks \in MixedBlockSeqs
    /\ Len(emissions) = Len(blocks)
    /\ \A i \in 1..Len(blocks) :
           /\ emissions[i].kind \in {"none", "image", "text", "skip"}
           /\ emissions[i].leaks \in BOOLEAN

\* Failure 1: only a safe, well-formed base64 block becomes an image item.
SafeImagesOnly == formatted => (emission.kind = "image" => block.mt \in SafeSet /\ block.shape = "valid")

\* Failure 2: filtered text metadata carries no bytes and no remote URL.
NoLeakInMetadata == emission.kind = "text" => emission.leaks = FALSE

\* Failure 3: an unsupported visual file never comes back as raw content.
UnsafeVisualMetadataOnly == dispatched.kind = "none" \/ (file.mt \notin SafeSet => dispatched.kind = "note")

\* Failure 4: no block of the mixed array is dropped, whatever its position.
\* The gate contract is restated here, not called from Gate or the emitting
\* action, so a sabotage of either cannot satisfy the invariant by itself.
EveryBlockGated ==
    emissions /= EmissionsNone =>
        /\ Len(emissions) = Len(blocks)
        /\ \A i \in 1..Len(blocks) : emissions[i] = BlockGateOf(blocks[i])
====
