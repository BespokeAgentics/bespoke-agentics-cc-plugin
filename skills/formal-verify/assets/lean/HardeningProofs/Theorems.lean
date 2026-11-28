-- Models: order-status.example.mjs
-- Theorems over the table that the exporter writes to Generated.lean.
-- Every proof is `decide`: Lean evaluates the claim over the whole finite table.
-- A proof that stops compiling after a table change is the point. Fix the table
-- or change the theorem on purpose. Do not weaken a theorem to make it pass.
import HardeningProofs.Generated

namespace Generated

def canTransition (s t : Status) : Bool := transitions.contains (s, t)
def isTerminal (s : Status) : Bool := terminal.contains s

/-- `Status.all` lists every status, so `∀ s ∈ Status.all` below means "for all statuses".
    This is the one proof by cases. It breaks if the exporter drops a constructor. -/
theorem all_complete : ∀ s : Status, s ∈ Status.all := by
  intro s
  cases s <;> decide

/-- No status is listed twice. -/
theorem all_nodup : Status.all.Nodup := by decide

/-- Partition, completeness: every status is terminal, retryable or active. -/
theorem partition_complete :
    ∀ s ∈ Status.all, terminal.contains s ∨ retryable.contains s ∨ active.contains s := by
  decide

/-- Partition, disjointness: no status is in two groups. -/
theorem partition_disjoint :
    ∀ s ∈ Status.all,
      ¬(terminal.contains s ∧ retryable.contains s) ∧
      ¬(terminal.contains s ∧ active.contains s) ∧
      ¬(retryable.contains s ∧ active.contains s) := by
  decide

/-- A terminal status has no outgoing transition. -/
theorem terminal_has_no_exit :
    ∀ s ∈ Status.all, ∀ t ∈ Status.all, isTerminal s = true → canTransition s t = false := by
  decide

/-- No stuck status: every non-terminal status can move somewhere. -/
theorem non_terminal_can_move :
    ∀ s ∈ Status.all, isTerminal s = false → ∃ t ∈ Status.all, canTransition s t = true := by
  decide

/-- No transition from a status to itself. -/
theorem no_self_transition : ∀ s ∈ Status.all, canTransition s s = false := by
  decide

end Generated
