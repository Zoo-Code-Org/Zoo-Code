---------------------------- MODULE ReadFileFeedback ----------------------------
\* Source: a queued read rejection carries text or image feedback.
\* Sink: native or legacy ReadFileTool sends the final result to the model.
\* Failure: an image-only rejection loses its feedback without a notice.
\* Invariant: the result has the image, text, or a clear unsupported-image notice.
\* Expected: native and legacy drop faults violate the invariant.
\* Cost: safe 16 states; native drop fault 12; legacy drop fault 16.
\* Findings: #3027, 1 added; text delivery and empty text with an image are covered.
\* Gap: model API parsing and image support changes are outside this model.
\* TLC 2.19 direct: safe passes; both drop faults violate NoSilentFeedback.

CONSTANTS DropNativeImage, DropLegacyImage
VARIABLES phase, pathKind, feedback, imageSupport, result
vars == <<phase, pathKind, feedback, imageSupport, result>>

Init == /\ phase = "rejected"
        /\ pathKind \in {"native", "legacy"}
        /\ feedback \in {"text", "image"}
        /\ imageSupport \in BOOLEAN
        /\ result = "none"

SendResult == /\ phase = "rejected"
              /\ result' = IF feedback = "text" THEN "text"
                            ELSE IF ~imageSupport THEN "notice"
                            ELSE IF pathKind = "native" /\ DropNativeImage THEN "none"
                            ELSE IF pathKind = "legacy" /\ DropLegacyImage THEN "none"
                            ELSE "image"
              /\ phase' = "done"
              /\ UNCHANGED <<pathKind, feedback, imageSupport>>

Next == SendResult
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"rejected", "done"}
          /\ pathKind \in {"native", "legacy"}
          /\ feedback \in {"text", "image"}
          /\ imageSupport \in BOOLEAN
          /\ result \in {"none", "text", "image", "notice"}
NoSilentFeedback == (phase = "done") =>
                    (IF feedback = "text" THEN result = "text"
                     ELSE IF imageSupport THEN result = "image" ELSE result = "notice")
=============================================================================
