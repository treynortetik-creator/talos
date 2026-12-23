-------------------------- MODULE SessionOwnership --------------------------
EXTENDS Naturals, FiniteSets

CONSTANT Sessions
Main == "main"
Thread == "thread"
Pane == "pane"
SDK == "sdk"
Engines == {Pane, SDK}
Other(e) == IF e = Pane THEN SDK ELSE Pane
ASSUME Sessions \in (SUBSET {Main, Thread}) \ {{}}

VARIABLES desired, live, holds, busy, mainStart, marker, wantStop, phone, slot
hosts == <<desired, live, holds, busy, mainStart>>
control == <<marker, wantStop, phone, slot>>
ownership == <<hosts, control>>

\* A hold outlives the process until the session id / owed pointer is given
\* back. For Main it represents the serialized switch waiting for 'stopped'.
HostInit ==
    /\ desired \in [Sessions -> Engines]
    /\ live = [s \in Sessions |-> {desired[s]}]
    /\ holds = live
    /\ busy = {} /\ mainStart = "none"
    /\ marker = "none" /\ wantStop = FALSE
    /\ phone = "empty" /\ slot = "empty"

Flip(s) ==
    /\ desired' = [desired EXCEPT ![s] = Other(@)]
    /\ UNCHANGED <<live, holds, busy, mainStart, control>>

Turn(s) ==
    /\ live[s] # {}
    /\ busy' = IF s \in busy THEN busy \ {s} ELSE busy \cup {s}
    /\ UNCHANGED <<desired, live, holds, mainStart, control>>

Retire(s,e) ==
    /\ e \in live[s] /\ e # desired[s] /\ s \notin busy
    /\ live' = [live EXCEPT ![s] = @ \ {e}]
    /\ mainStart' = IF s = Main THEN "switch" ELSE mainStart
    /\ UNCHANGED <<desired, busy, holds, control>>

Give(s,e) ==
    /\ e \in holds[s] \ live[s] /\ (e # desired[s] \/ s = Main)
    /\ holds' = [holds EXCEPT ![s] = @ \ {e}]
    /\ UNCHANGED <<desired, busy, live, mainStart, control>>

Launch(s,e) ==
    /\ desired[s] = e /\ e \notin live[s]
    /\ Other(e) \notin holds[s]
    \* MainRuntime.tick starts on switch completion without reading the marker.
    \* Owner Stop cancels switching; an accepted explicit Start also arms launch.
    /\ s # Main \/ mainStart # "none"
    /\ mainStart' = IF s = Main THEN "none" ELSE mainStart
    /\ live' = [live EXCEPT ![s] = @ \cup {e}]
    /\ holds' = [holds EXCEPT ![s] = @ \cup {e}]
    /\ UNCHANGED <<desired, busy, control>>

\* Local control occupies the same slot as a published phone request.
Local(word) ==
    /\ slot = "empty"
    /\ slot' = word
    /\ wantStop' = IF word = "start" THEN FALSE ELSE wantStop
    /\ UNCHANGED <<hosts, marker, phone>>

\* One verified tap at a time. sent -> received splits device issue from
\* receipt; stale marks a Start signed before Stop took effect (#720).
Tap(word) ==
    /\ phone = "empty"
    /\ phone' = IF word = "start" THEN "sentStart" ELSE "sentStop"
    /\ wantStop' = IF word = "start" THEN FALSE ELSE wantStop
    /\ UNCHANGED <<hosts, marker, slot>>

Receive ==
    /\ phone \in {"sentStart","sentStop"}
    /\ phone' = IF phone = "sentStart" THEN "receivedStart" ELSE "receivedStop"
    /\ UNCHANGED <<hosts, marker, wantStop, slot>>

Publish ==
    /\ phone \in {"receivedStart","receivedStop","stale"}
    /\ slot' = IF slot # "empty" \/ phone = "stale" THEN slot
               ELSE IF phone = "receivedStart" THEN "start" ELSE "stop"
    /\ phone' = "empty"
    /\ UNCHANGED <<hosts, marker, wantStop>>

ApplyStop ==
    /\ slot \in {"stop","agentStop"}
    /\ marker' = IF slot = "stop" \/ marker = "owner" THEN "owner" ELSE "agent"
    /\ wantStop' = (wantStop \/ slot = "stop")
    /\ phone' = IF phone \in {"sentStart","receivedStart"} THEN "stale" ELSE phone
    /\ slot' = "empty"
    /\ live' = [live EXCEPT ![Main] = {}]
    /\ holds' = [holds EXCEPT ![Main] = {}]
    /\ busy' = busy \ {Main}
    /\ mainStart' = "none"
    /\ UNCHANGED desired

ApplyStart ==
    /\ slot \in {"start","agentStart"}
    /\ marker' = IF slot = "agentStart" /\ marker = "owner" THEN marker ELSE "none"
    /\ slot' = "empty"
    /\ mainStart' = IF marker' = "none" /\ live[Main] = {} THEN "explicit" ELSE mainStart
    /\ UNCHANGED <<desired, live, holds, busy, phone, wantStop>>

\* A parked dedicated session keeps its conversation. An explicit resume
\* or a later cold pointer may launch it. A turn Stop that succeeds with
\* interrupt leaves the child up; if it must end the child it parks it.
ParkThread ==
    /\ Thread \in Sessions /\ live[Thread] # {}
    /\ live' = [live EXCEPT ![Thread] = {}]
    /\ busy' = busy \ {Thread}
    /\ UNCHANGED <<desired, holds, mainStart, control>>

EngineStep ==
    \/ ParkThread
    \/ \E s \in Sessions :
        Flip(s) \/ Turn(s) \/ \E e \in Engines : Retire(s,e) \/ Give(s,e) \/ Launch(s,e)

HostStep ==
    \/ EngineStep
    \/ /\ Main \in Sessions
       /\ \/ \E w \in {"stop","start","agentStart","agentStop"} : Local(w)
          \/ \E w \in {"start","stop"} : Tap(w)
          \/ Receive \/ Publish \/ ApplyStop \/ ApplyStart

OneOwner == \A s \in Sessions : Cardinality(live[s]) <= 1
OwnerStopStands == wantStop => marker = "owner" /\ live[Main] = {}
=============================================================================
