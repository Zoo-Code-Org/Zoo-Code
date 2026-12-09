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
\* Invariant SafeImagesOnly: an emitted image item has a safe media type and a
\* well-formed payload.
\* Invariant NoLeakInMetadata: a filtered block emits metadata that leaks nothing.
\* Invariant UnsafeVisualMetadataOnly: a read file with an unsafe visual media
\* type is dispatched to the metadata note, whatever the detector says.
\* Scope: one block, one formatter decision, one file dispatch decision. The
\* binary detector, payload parsers, providers and the display path are oracles.
\* URL sources stay skipped (pinned by existing tests).
\* Expect NoSafeFilter to fail SafeImagesOnly on base64 + image/x-icon + valid.
\* Expect LeakyMetadata to fail NoLeakInMetadata on base64 + image/x-icon.
\* Expect BinaryFirst to fail UnsafeVisualMetadataOnly on image/svg+xml + text.
\* Ratchet (PR #2854 CR round 1, 2026-12-09): covered 2, added 1, gap 0.
\* Covered: the filtered-block metadata mandate (thread spec.ts:413) and the
\* metadata-only filter (Regression Evidence check) - Gate already expressed both.
\* Added: UnsafeVisualMetadataOnly + the DispatchOf stage, from the MIME gate
\* before binary dispatch thread on ReadFileTool.ts:357.
\* Cost: base 2320, BinaryFirst 1157, LeakyMetadata 654, NoSafeFilter 654
\* distinct states, seconds each (2026-12-09).
EXTENDS Naturals

VARIABLES file, dispatched, block, emission, formatted
vars == <<file, dispatched, block, emission, formatted>>

SourceTypes == {"base64", "url"}
MediaTypes == {"image/jpeg", "image/png", "image/gif", "image/webp", "image/x-icon", "image/svg+xml", "image/bmp", "image/tiff", "image/avif"}
PayloadShapes == {"valid", "malformed"}
Detected == {"binary", "text"}
\* The provider-safe image set from src/utils/imageMime.ts.
SafeSet == {"image/jpeg", "image/png", "image/gif", "image/webp"}
Blocks == [st: SourceTypes, mt: MediaTypes, shape: PayloadShapes]
Files == [mt: MediaTypes, detected: Detected]

\* The formatter gate. The text branch never carries payload bytes or a URL.
Gate ==
    IF block.st = "base64" /\ block.mt \in SafeSet /\ block.shape = "valid"
    THEN [kind |-> "image", leaks |-> FALSE]
    ELSE IF block.st = "base64"
    THEN [kind |-> "text", leaks |-> FALSE]
    ELSE [kind |-> "skip", leaks |-> FALSE]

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

Dispatch == /\ dispatched' = DispatchOf(file)
            /\ IF DispatchOf(file).kind = "ingest"
               THEN block' = [st |-> "base64", mt |-> file.mt, shape |-> "valid"]
               ELSE UNCHANGED block
            /\ UNCHANGED <<emission, formatted, file>>

Emit == /\ emission' = Gate
        /\ formatted' = TRUE
        /\ UNCHANGED <<file, dispatched, block>>

Next == Dispatch \/ Emit

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ file \in Files
    /\ dispatched.kind \in {"none", "note", "raw", "ingest"}
    /\ block \in Blocks
    /\ emission.kind \in {"none", "image", "text", "skip"}
    /\ emission.leaks \in BOOLEAN
    /\ formatted \in BOOLEAN

\* Failure 1: only a safe, well-formed base64 block becomes an image item.
SafeImagesOnly == formatted => (emission.kind = "image" => block.mt \in SafeSet /\ block.shape = "valid")

\* Failure 2: filtered text metadata carries no bytes and no remote URL.
NoLeakInMetadata == emission.kind = "text" => emission.leaks = FALSE

\* Failure 3: an unsupported visual file never comes back as raw content.
UnsafeVisualMetadataOnly == dispatched.kind = "none" \/ (file.mt \notin SafeSet => dispatched.kind = "note")
====
