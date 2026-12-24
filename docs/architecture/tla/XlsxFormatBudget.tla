---- MODULE XlsxFormatBudget ----
\* Models formatWorkbook in src/integrations/misc/extract-text-from-xlsx.ts.
\* Failure: a sparse span or a later sheet exceeds the shared cell budget.
\* Invariant: accepted spans and text stay within their workbook budgets.
\* Cost: two sheets and spans up to four; TLC runs in seconds. Agent time is not measured.
\* Result: 110 safe states; populated, reset, and blank-filter faults fail at 43, 88, and 28 states.
\* Finding: a count of populated cells, a sheet reset, or a skipped blank span exceeds the budget.
\* Review ratchet: #3034 full Codex Search review, 1 covered (blank tail span),
\* 0 added here, 3 added in XlsxFormatOutput, 0 gaps.
\* Limits: ExcelJS loading, sparse row creation, row limit, and rendering need real-code tests.

EXTENDS Naturals

CONSTANTS CellCap, TextCap, Mode
VARIABLES sheet, used, realUsed, textLen, stopped
vars == <<sheet, used, realUsed, textLen, stopped>>

Init == /\ sheet = 1 /\ used = 0 /\ realUsed = 0 /\ textLen = 0 /\ stopped = FALSE

AddRow(span, populated, chars) ==
    /\ ~stopped
    /\ span \in 1..4 /\ populated \in 1..span /\ chars \in 0..3
    /\ LET charge == IF Mode = "Populated" THEN populated
                     ELSE IF Mode = "SkipBlank" /\ chars = 0 THEN 0 ELSE span
       IN IF used + charge > CellCap \/ textLen + chars > TextCap
          THEN /\ stopped' = TRUE
               /\ UNCHANGED <<used, realUsed, textLen>>
          ELSE /\ used' = used + charge
               /\ realUsed' = realUsed + span
               /\ textLen' = textLen + chars
               /\ UNCHANGED stopped
    /\ UNCHANGED sheet

NextSheet == /\ sheet = 1 /\ ~stopped
             /\ sheet' = 2
             /\ used' = IF Mode = "Reset" THEN 0 ELSE used
             /\ UNCHANGED <<realUsed, textLen, stopped>>

Next == (\E span \in 1..4 : \E populated \in 1..span : \E chars \in 0..3 : AddRow(span, populated, chars)) \/ NextSheet
Spec == Init /\ [][Next]_vars

TypeOK == /\ sheet \in 1..2 /\ used \in 0..CellCap
          /\ realUsed \in Nat /\ textLen \in Nat /\ stopped \in BOOLEAN
RealBudget == realUsed <= CellCap
TextBudget == textLen <= TextCap

====
