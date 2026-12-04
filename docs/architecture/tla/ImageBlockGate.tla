---- MODULE ImageBlockGate ----
\* Source: ReadFileTool.handleBinaryFile reads a visual file into an image block;
\* resolveImageMentions and the chat attach paths build the same block shape.
\* Sink: OpenAiCodexHandler.formatFullConversation and convertToResponsesApiInput
\* turn a base64 image block into an input_image request item.
\* Failure 1: an image block with a media type outside the provider-safe set, or
\* a malformed base64 payload, is emitted as an input_image item.
\* Failure 2: the text metadata emitted for a filtered block carries the base64
\* payload or a remote URL.
\* Invariant SafeImagesOnly: an emitted image item has a safe media type and a
\* well-formed payload.
\* Invariant NoLeakInMetadata: a filtered block emits metadata that leaks nothing.
\* Scope: one block, one formatter decision. Payload parsers, providers and the
\* display path are oracles. URL sources stay skipped (pinned by existing tests).
\* Expect NoSafeFilter to fail SafeImagesOnly on base64 + image/x-icon + valid.
\* Expect LeakyMetadata to fail NoLeakInMetadata on base64 + image/x-icon.
\* Cost: base 72, sabotage 41 distinct states per cfg, under one second each (2026-12-05).
EXTENDS Naturals

VARIABLES block, emission, formatted
vars == <<block, emission, formatted>>

SourceTypes == {"base64", "url"}
MediaTypes == {"image/jpeg", "image/png", "image/gif", "image/webp", "image/x-icon", "image/svg+xml", "image/bmp", "image/tiff", "image/avif"}
PayloadShapes == {"valid", "malformed"}
\* The provider-safe image set from src/utils/imageMime.ts.
SafeSet == {"image/jpeg", "image/png", "image/gif", "image/webp"}
Blocks == [st: SourceTypes, mt: MediaTypes, shape: PayloadShapes]

\* The formatter gate. The text branch never carries payload bytes or a URL.
Gate ==
    IF block.st = "base64" /\ block.mt \in SafeSet /\ block.shape = "valid"
    THEN [kind |-> "image", leaks |-> FALSE]
    ELSE IF block.st = "base64"
    THEN [kind |-> "text", leaks |-> FALSE]
    ELSE [kind |-> "skip", leaks |-> FALSE]

Init == /\ block \in Blocks
        /\ emission = [kind |-> "none", leaks |-> FALSE]
        /\ formatted = FALSE

Emit == /\ emission' = Gate
        /\ formatted' = TRUE
        /\ UNCHANGED block

Next == Emit

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ block \in Blocks
    /\ emission.kind \in {"none", "image", "text", "skip"}
    /\ emission.leaks \in BOOLEAN
    /\ formatted \in BOOLEAN

\* Failure 1: only a safe, well-formed base64 block becomes an image item.
SafeImagesOnly == formatted => (emission.kind = "image" => block.mt \in SafeSet /\ block.shape = "valid")

\* Failure 2: filtered text metadata carries no bytes and no remote URL.
NoLeakInMetadata == emission.kind = "text" => emission.leaks = FALSE
====
