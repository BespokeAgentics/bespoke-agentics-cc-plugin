-- GENERATED from order-status.example.mjs by export-state-tables. Do not edit.
namespace Generated

inductive Status where
  | pending
  | paymentFailed
  | paid
  | shipped
  | delivered
  | cancelled
  | refunded
  deriving DecidableEq, Repr

def Status.all : List Status := [.pending, .paymentFailed, .paid, .shipped, .delivered, .cancelled, .refunded]

def terminal : List Status := [.cancelled, .refunded]
def retryable : List Status := [.paymentFailed]
def active : List Status := [.pending, .paid, .shipped, .delivered]

def transitions : List (Status × Status) := [
  (.pending, .paid),
  (.pending, .paymentFailed),
  (.pending, .cancelled),
  (.paymentFailed, .pending),
  (.paymentFailed, .cancelled),
  (.paid, .shipped),
  (.paid, .refunded),
  (.shipped, .delivered),
  (.delivered, .refunded)
]

end Generated
