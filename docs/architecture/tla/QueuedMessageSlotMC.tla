---- MODULE QueuedMessageSlotMC ----
\* Model-checking settings for QueuedMessageSlot. Each mode drops one guard.
\* Fix is the production shape. Overwrite is the code before the fix.
EXTENDS QueuedMessageSlot

\* Fix: every guard on.
FixInflight == TRUE
FixSlotFree == TRUE
FixStart == TRUE
FixClick == TRUE
FixDirect == TRUE
FixStale == TRUE
FixTail == FALSE

\* Overwrite: no guard on. The pre-fix code also drained without the gate.
OldInflight == FALSE
OldSlotFree == FALSE
OldStart == FALSE
OldClick == FALSE
OldDirect == FALSE
OldStale == FALSE
OldTail == FALSE

\* UngatedDrain: Fix minus the drain gate.
UngatedInflight == FALSE
UngatedSlotFree == FALSE

\* The modes that drop one guard. Each other operator keeps the Fix value.
NoInflightGuard == FALSE
NoSlotFreeGuard == FALSE
NoStartReturns == FALSE
NoClickReturns == FALSE
NoDirectReturns == FALSE
NoStaleGuard == FALSE

TailForcedTail == TRUE

====
