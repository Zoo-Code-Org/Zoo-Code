---- MODULE ViewStateReadMergeMC ----
\* Model-checking settings for ViewStateReadMerge. Each variant cfg maps Mode to one sabotage below.
EXTENDS ViewStateReadMerge

SharedWinsOverBufferMode == "SharedWinsOverBuffer"
ApiConfigSpreadOverlayOnSharedMode == "ApiConfigSpreadOverlayOnShared"
UnsetFieldHidesDefaultMode == "UnsetFieldHidesDefault"
MidReadBufferRewriteMode == "MidReadBufferRewrite"
LiveOverlayPresenceMode == "LiveOverlayPresence"

====
