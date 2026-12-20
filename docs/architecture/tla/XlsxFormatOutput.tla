---- MODULE XlsxFormatOutput ----
EXTENDS Naturals
\* Source: a blank draft, an accepted row, or a near-limit output.
\* Sink: the formatted workbook text and truncation notice.
\* Failures: a blank draft hides later text, truncation trims accepted
\* bytes, or the notice exceeds the output limit.
\* Invariants: later fitting text remains, accepted bytes remain, and
\* the final output stays inside the full text cap.
\* Before the fix, expect each disabled rule to violate one invariant.
\* Review ratchet: #3034 full Codex Search review, 0 covered, 3 added,
\* 0 gaps. Real workbook tests replay each output case.
\* Cost: one three-scenario model. Base passes 6 states. Blank, trim,
\* and notice-reserve faults fail at 4, 5, and 6 states.
\* Limit: ExcelJS row parsing is an oracle. XlsxFormatBudget checks spans.

CONSTANTS SkipBlankDraft, PreserveAccepted, ReserveNotice
VARIABLES scenario, laterKept, prefixIntact, outputLen, phase
vars == <<scenario, laterKept, prefixIntact, outputLen, phase>>

Init ==
    /\ scenario \in {"blank", "trailing", "reserve"}
    /\ laterKept = FALSE
    /\ prefixIntact = TRUE
    /\ outputLen = 0
    /\ phase = "format"

Finish ==
    /\ phase = "format"
    /\ laterKept' = IF scenario = "blank" THEN SkipBlankDraft ELSE laterKept
    /\ prefixIntact' = IF scenario = "trailing" THEN PreserveAccepted ELSE prefixIntact
    /\ outputLen' = IF scenario = "reserve" THEN IF ReserveNotice THEN 7 ELSE 9 ELSE 0
    /\ phase' = "done"
    /\ UNCHANGED scenario

Spec == Init /\ [][Finish]_vars
TypeOK == scenario \in {"blank", "trailing", "reserve"} /\ laterKept \in BOOLEAN
          /\ prefixIntact \in BOOLEAN /\ outputLen \in 0..9 /\ phase \in {"format", "done"}
LaterFits == (phase = "done" /\ scenario = "blank") => laterKept
AcceptedBytesRemain == (phase = "done" /\ scenario = "trailing") => prefixIntact
FinalOutputBounded == outputLen <= 7
====
