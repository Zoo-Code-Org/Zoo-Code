---- MODULE XlsxFormatOutput ----
EXTENDS Naturals
\* Source: a blank draft, an accepted row, or a near-limit output.
\* Sink: the formatted workbook text and truncation notice.
\* Failures: a blank draft hides later text, truncation trims accepted
\* bytes, or the notice exceeds the output limit.
\* Invariants: later fitting text remains, accepted bytes remain, and
\* the final output stays inside the full text cap.
\* Before the fix, expect each disabled rule to violate one invariant.
\* Review ratchet: #3034 full Claude review, 3 validation findings covered,
\* 0 new production findings, 0 gaps. Real workbook tests replay each case.
\* Cost: three bounded input cases. Base and three faults run in seconds.
\* Limit: This abstracts ExcelJS values and row enumeration. The separate
\* XlsxFormatBudget model handles sheet and cell spans without a product space.

CONSTANTS SkipBlankDraft, PreserveAccepted, ReserveNotice
VARIABLES scenario, prefixLen, rowLen, noticeLen, cap, rowHasContent,
          laterKept, acceptedLen, outputLen, phase
vars == <<scenario, prefixLen, rowLen, noticeLen, cap, rowHasContent,
          laterKept, acceptedLen, outputLen, phase>>

Init ==
    /\ scenario \in {"blank", "trailing", "reserve"}
    /\ prefixLen = CASE scenario = "blank" -> 6
                     [] scenario = "trailing" -> 3
                     [] OTHER -> 5
    /\ rowLen = CASE scenario = "blank" -> 3
                  [] scenario = "trailing" -> 2
                  [] OTHER -> 2
    /\ noticeLen = 2
    /\ cap = 7
    /\ rowHasContent = (scenario # "blank")
    /\ laterKept = FALSE
    /\ acceptedLen = 0
    /\ outputLen = prefixLen
    /\ phase = "format"

Finish ==
    /\ phase = "format"
    /\ LET effectiveRowLen == IF rowHasContent THEN rowLen ELSE 0
           available == cap - prefixLen - IF scenario = "reserve" /\ ReserveNotice THEN noticeLen ELSE 0
           rowFits == effectiveRowLen <= available
       IN /\ laterKept' = IF scenario = "blank"
                            THEN (SkipBlankDraft \/ rowLen <= available)
                            ELSE laterKept
          /\ acceptedLen' = IF scenario = "trailing" /\ rowFits
                             THEN IF PreserveAccepted THEN rowLen ELSE rowLen - 1
                             ELSE 0
          /\ outputLen' = IF scenario = "reserve"
                            THEN prefixLen + IF rowFits THEN rowLen + noticeLen ELSE noticeLen
                            ELSE prefixLen + IF rowFits THEN effectiveRowLen ELSE 0
    /\ phase' = "done"
    /\ UNCHANGED <<scenario, prefixLen, rowLen, noticeLen, cap, rowHasContent>>

Spec == Init /\ [][Finish]_vars
TypeOK == /\ scenario \in {"blank", "trailing", "reserve"}
          /\ prefixLen \in 0..7 /\ rowLen \in 0..7 /\ noticeLen \in 0..7
          /\ cap = 7 /\ rowHasContent \in BOOLEAN /\ laterKept \in BOOLEAN
          /\ acceptedLen \in 0..7 /\ outputLen \in 0..9
          /\ phase \in {"format", "done"}
LaterFits == (phase = "done" /\ scenario = "blank" /\ prefixLen + 1 <= cap) => laterKept
AcceptedBytesRemain == (phase = "done" /\ scenario = "trailing") => acceptedLen = rowLen
FinalOutputBounded == outputLen <= cap
====
