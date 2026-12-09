------------------------------ MODULE Handover ------------------------------
EXTENDS SessionOwnership
CONSTANT Ids, EnableControl, Fallback
VARIABLES route, inbox, attempts, delivered, accepted, wakes, timer
payload == <<route, inbox, attempts, delivered, accepted>>
data == <<payload, wakes, timer>>
Count(n) == IF n = 2 THEN 2 ELSE n + 1
vars == <<ownership, data>>

Init ==
    /\ HostInit
    /\ wakes = {} /\ timer = [m \in Ids |-> "open"]
    /\ route = [m \in Ids |-> "none"]
    /\ inbox = [m \in Ids |-> "none"]
    /\ attempts = [m \in Ids |-> 0]
    /\ delivered = [m \in Ids |-> 0]
    /\ accepted = {}

\* Worker pointers are level-triggered: any number can denote the same set
\* of unclaimed route rows. Reading the payload consumes the worker claim.
ArriveThread(m) ==
    /\ Thread \in Sessions /\ m \notin accepted
    /\ accepted' = accepted \cup {m}
    /\ route' = [route EXCEPT ![m] = "unclaimed"]
    /\ wakes' = wakes \cup {desired[Thread]}
    /\ UNCHANGED <<inbox, attempts, delivered>>

ReadThread ==
    /\ Thread \in Sessions /\ wakes \cap live[Thread] # {}
    /\ \E m \in Ids : route[m] = "unclaimed"
    /\ route' = [m \in Ids |-> IF route[m] = "unclaimed" THEN "worker" ELSE route[m]]
    /\ delivered' = [m \in Ids |-> IF route[m] = "unclaimed" THEN Count(delivered[m]) ELSE delivered[m]]
    /\ wakes' = wakes \ live[Thread]
    /\ UNCHANGED <<inbox, attempts, accepted>>

\* Collapse time to the observations made at successive claim deadlines.
SwitchHeld == Thread \in Sessions /\ holds[Thread] \ {desired[Thread]} # {}
Deadline(m) ==
    /\ route[m] = "unclaimed"
    /\ timer' = [timer EXCEPT ![m] =
          IF SwitchHeld THEN "held" ELSE IF @ = "held" THEN "grace" ELSE "fall"]
    /\ UNCHANGED <<wakes, payload>>

\* claimLate takes the Main claim and writes its intent in one transaction.
FallbackClaim(m) ==
    /\ Fallback /\ Main \in Sessions /\ route[m] = "unclaimed"
    /\ timer[m] = "fall" /\ ~SwitchHeld
    /\ route' = [route EXCEPT ![m] = "emitting"]
    /\ UNCHANGED <<inbox, attempts, delivered, accepted>>

QueueForMain == SDK \in live[Main] \/ (Pane \in live[Main] /\ desired[Main] = SDK)
EmitMain(m) ==
    /\ Main \in Sessions /\ live[Main] # {}
    /\ m \notin accepted \/ route[m] = "emitting"
    /\ accepted' = accepted \cup {m}
    /\ route' = IF route[m] = "emitting" THEN [route EXCEPT ![m] = "sent"] ELSE route
    /\ inbox' = IF QueueForMain /\ inbox[m] = "none"
                THEN [inbox EXCEPT ![m] = "queued"] ELSE inbox
    /\ delivered' = IF QueueForMain THEN delivered ELSE [delivered EXCEPT ![m] = Count(@)]
    /\ UNCHANGED attempts

\* mainEmit returned. The router can clear the intent or a restart can
\* recover it. An interrupted emit before delivery also leaves its intent.
CompleteFallback(m) ==
    /\ route[m] = "sent"
    /\ route' = [route EXCEPT ![m] = "done"]
    /\ UNCHANGED <<inbox, attempts, delivered, accepted>>

RestartBridge(m) ==
    /\ route[m] \in {"sent","emitting","awaitRestart"}
    /\ route' = [route EXCEPT ![m] = "retry"]
    /\ UNCHANGED <<inbox, attempts, delivered, accepted>>

Retry(m) ==
    /\ route[m] = "retry"
    /\ \/ /\ route' = [route EXCEPT ![m] = "emitting"]
          /\ UNCHANGED attempts
       \/ /\ attempts' = [attempts EXCEPT ![m] = @ + 1]
          /\ route' = [route EXCEPT ![m] = IF attempts'[m] = 3 THEN "done" ELSE "awaitRestart"]
    /\ UNCHANGED <<inbox, delivered, accepted>>

\* The SDK read returns a durable batch id. An ack deletes the row; an
\* SDK -> pane handover before ack makes the pane recover and send the row.
ReadSDK(m) ==
    /\ SDK \in live[Main] /\ inbox[m] = "queued"
    /\ inbox' = [inbox EXCEPT ![m] = "claimed"]
    /\ delivered' = [delivered EXCEPT ![m] = Count(@)]
    /\ UNCHANGED <<route, attempts, accepted>>

AckSDK(m) ==
    /\ SDK \in live[Main] /\ inbox[m] = "claimed"
    /\ inbox' = [inbox EXCEPT ![m] = "none"]
    /\ UNCHANGED <<route, attempts, delivered, accepted>>

ReplayPane(m) ==
    /\ Pane \in live[Main] /\ desired[Main] = Pane
    /\ inbox[m] \in {"queued","claimed"}
    /\ inbox' = [inbox EXCEPT ![m] = "none"]
    /\ delivered' = [delivered EXCEPT ![m] = Count(@)]
    /\ UNCHANGED <<route, attempts, accepted>>

\* The last owner writes its outstanding pointer to session-handoff before
\* dropping the hold. The next side takes that bit when it resumes the id.
OwnershipStep ==
    /\ IF EnableControl THEN HostStep ELSE EngineStep
    /\ wakes' = IF Thread \notin Sessions THEN wakes
                ELSE IF holds[Thread] \ holds'[Thread] # {}
                     THEN IF wakes \cap holds[Thread] # {}
                          THEN (wakes \ holds[Thread]) \cup {"handoff"} ELSE wakes
                ELSE IF live'[Thread] \ live[Thread] # {} /\ "handoff" \in wakes
                     THEN (wakes \ {"handoff"}) \cup live'[Thread] ELSE wakes
    /\ UNCHANGED <<timer, payload>>

Next ==
    \/ OwnershipStep
    \/ /\ UNCHANGED ownership
       /\ \/ /\ UNCHANGED timer
             /\ (ReadThread \/ \E m \in Ids : ArriveThread(m))
          \/ \E m \in Ids : Deadline(m)
          \/ /\ UNCHANGED <<wakes, timer>>
             /\ \E m \in Ids :
                 FallbackClaim(m) \/ EmitMain(m) \/ CompleteFallback(m)
                 \/ RestartBridge(m) \/ Retry(m)
                 \/ (Main \in Sessions /\ (ReadSDK(m) \/ AckSDK(m) \/ ReplayPane(m)))

NoDuplicate == \A m \in Ids : delivered[m] <= 1
NoLoss == \A m \in accepted :
    delivered[m] > 0 \/ inbox[m] # "none"
    \/ route[m] \in {"unclaimed","emitting","sent","retry","awaitRestart"}
=============================================================================
