----------------------------- MODULE ClaimRace -----------------------------
\* Models: src/jobs/claim-job.ts
\*
\* Workers race to claim one queued job. The production code is one of:
\*
\*   AtomicClaim = TRUE   UPDATE jobs SET status = 'claimed', owner = $w
\*                        WHERE id = $id AND status = 'queued'
\*                        One statement. The row lock serializes it, so one
\*                        TLA+ action is an honest model.
\*
\*   AtomicClaim = FALSE  SELECT status ...; if queued then UPDATE ... (no
\*                        status guard). Two round trips, so two TLA+ actions.
\*                        Another worker can run between them.
\*
\* Narrowing assumptions: one job, no worker crash, no lease expiry. A spec for
\* leases adds a clock and an Expire action. It does not reuse this one.

EXTENDS Naturals, FiniteSets

CONSTANTS Workers, AtomicClaim

VARIABLES status, pc, holders

vars == <<status, pc, holders>>

Init ==
  /\ status = "queued"
  /\ pc = [w \in Workers |-> "idle"]
  /\ holders = {}

\* Compare-and-swap claim: check and write in one step.
CasClaim(w) ==
  /\ AtomicClaim
  /\ pc[w] = "idle"
  /\ IF status = "queued"
       THEN /\ status' = "claimed"
            /\ holders' = holders \cup {w}
            /\ pc' = [pc EXCEPT ![w] = "working"]
       ELSE /\ pc' = [pc EXCEPT ![w] = "lost"]
            /\ UNCHANGED <<status, holders>>

\* Check-then-act claim, step 1: read the status.
Read(w) ==
  /\ ~AtomicClaim
  /\ pc[w] = "idle"
  /\ pc' = [pc EXCEPT ![w] = IF status = "queued" THEN "sawQueued" ELSE "lost"]
  /\ UNCHANGED <<status, holders>>

\* Check-then-act claim, step 2: write without re-checking.
Write(w) ==
  /\ ~AtomicClaim
  /\ pc[w] = "sawQueued"
  /\ status' = "claimed"
  /\ holders' = holders \cup {w}
  /\ pc' = [pc EXCEPT ![w] = "working"]

\* Every worker has finished. Stutter so TLC does not report a deadlock.
Done ==
  /\ \A w \in Workers : pc[w] \in {"working", "lost"}
  /\ UNCHANGED vars

Next == (\E w \in Workers : CasClaim(w) \/ Read(w) \/ Write(w)) \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in {"queued", "claimed"}
  /\ pc \in [Workers -> {"idle", "sawQueued", "working", "lost"}]
  /\ holders \subseteq Workers

\* At most one worker ever believes it holds the job.
NoDoubleClaim == Cardinality(holders) <= 1

=============================================================================
