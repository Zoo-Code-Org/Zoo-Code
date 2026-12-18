---- MODULE LmStudioCatalogReply ----
\* LmStudioCatalogReply: the LM Studio model-catalog request/reply chain.       
\* Source: the requestLmStudioModels case in webviewMessageHandler.ts and the    
\* phases of getLMStudioModels in src/api/providers/fetchers/lmstudio.ts.       
\* Sink: provider.postMessageToWebview with the lmStudioModels record.           
\* Failure 1: a request is left without any reply when the catalog is empty or  
\* the fetch fails. Invariant: RepliedAfterRequest.                             
\* Failure 2: a reachable server whose SDK channel or SDK listings yield        
\* nothing keeps an empty catalog although its OpenAI-compatible endpoint       
\* lists models, and a loaded-listing failure skips the fallback. Invariant:    
\* RestFallbackCovers.                                                          
\* Claim correction: an earlier failure sentence said a loaded-listing failure  
\* discards the fetched downloaded catalog. The red-verify replay on the real  
\* code disproved it: the catalog record persists through the outer catch. The 
\* invariant for it was dropped; the true defect is the skipped fallback and the
\* full error log.                                                              
\* Expect the unfixed model (sabotage cfgs) to fail each invariant on its named  
\* trace: empty final catalog with no reply, and a loaded-listing failure that  
\* aborts discovery before the fallback.                                         
\* Result: base cfg holds (57 states). NoReply (16 states), AbortFallback (18)  
\* and NoRestFallback (38) each fail only their named invariant. This           
\* reproduces the defects of issue 2678 at the model level before the code fix. 
\* Oracle inputs: the probe answer, the SDK channel state and the two SDK list  
\* answers. The webview listener is outside this model; it only consumes the    
\* posted record. The jump path of AbortFallback replies under the old          
\* non-empty guard, because that path models the old code as a whole.           
\* Review ratchet: 0 covered, 1 added, 0 gap. The added input value is the      
\* successful empty loaded listing (loaded = "empty", PR 2883 review 6213289867 
\* thread on ListLoaded): reachable only with sdkUp, adds nothing to the        
\* catalog, and SdkYieldsNone already reads a non-"ok" loaded result as no SDK  
\* models, so it needs no change. No new invariant: the widened domain is       
\* covered by the existing TypeOK, RepliedAfterRequest and RestFallbackCovers.  
EXTENDS Naturals
VARIABLES step, probe, sdkUp, downloaded, loaded, posted, replied
vars == <<step, probe, sdkUp, downloaded, loaded, posted, replied>>

AlwaysReply == TRUE
FallThroughOnLoadedFailure == TRUE
RestFallback == TRUE

Init == /\ step = 0
        /\ probe = "none"
        /\ sdkUp = TRUE
        /\ downloaded = "none"
        /\ loaded = "none"
        /\ posted = {}
        /\ replied = FALSE

(* The probe answer and the SDK channel state are oracle inputs. A failed probe *)
(* short circuits to the reply step, as the fetcher catch does.                  *)
Probe == /\ step = 0
         /\ probe' \in {"ids", "empty", "fail"}
         /\ sdkUp' \in BOOLEAN
         /\ step' = IF probe' = "fail" THEN 3 ELSE 1
         /\ UNCHANGED <<posted, replied, downloaded, loaded>>

(* A dead SDK channel makes both SDK listings throw. *)
ListDownloaded == /\ step = 1
                  /\ downloaded' \in IF sdkUp THEN {"ids", "empty", "fail"} ELSE {"fail"}
                  /\ step' = 2
                  /\ UNCHANGED <<posted, replied, loaded, probe, sdkUp>>

CatalogSoFar == IF downloaded = "ids" THEN {"d1"} ELSE {}

(* A loaded failure keeps the fetched catalog and, in the fixed code, falls *)
(* through to the reply step so the fallback still applies. The old code    *)
(* aborted discovery there, so the sabotage jumps straight to the reply.    *)
ListLoaded == /\ step = 2
              /\ loaded' \in IF sdkUp THEN {"ok", "empty", "fail"} ELSE {"fail"}
              /\ posted' = IF loaded' = "ok" THEN CatalogSoFar \cup {"d1"} ELSE CatalogSoFar
              /\ step' = IF loaded' = "fail" /\ ~FallThroughOnLoadedFailure THEN 4 ELSE 3
              /\ replied' = IF step' = 4 THEN (posted' /= {}) ELSE replied
              /\ UNCHANGED <<probe, sdkUp, downloaded>>

ReplyFinal == IF posted /= {}
              THEN posted
              ELSE (IF RestFallback /\ probe = "ids" THEN {"m1"} ELSE {})
ReplyPostIt == AlwaysReply \/ ReplyFinal /= {}

Reply == /\ step = 3
         /\ replied' = ReplyPostIt
         /\ posted' = (IF ReplyPostIt THEN ReplyFinal ELSE posted)
         /\ step' = 4
         /\ UNCHANGED <<probe, sdkUp, downloaded, loaded>>

Next == Probe \/ ListDownloaded \/ ListLoaded \/ Reply
Spec == Init /\ [][Next]_vars

TypeOK == /\ step \in 0..4
          /\ probe \in {"ids", "empty", "fail", "none"}
          /\ sdkUp \in BOOLEAN
          /\ downloaded \in {"ids", "empty", "fail", "none"}
          /\ loaded \in {"ok", "empty", "fail", "none"}
          /\ posted \in SUBSET {"m1", "d1"}
          /\ replied \in BOOLEAN

RepliedAfterRequest == step = 4 => replied

(* The SDK yields none when the channel is dead or both listings came up empty. *)
(* Then the OpenAI-compatible ids must reach the webview.                        *)
SdkYieldsNone == ~sdkUp \/ (downloaded /= "ids" /\ loaded /= "ok")

RestFallbackCovers == (step = 4 /\ probe = "ids" /\ SdkYieldsNone) => "m1" \in posted

====
