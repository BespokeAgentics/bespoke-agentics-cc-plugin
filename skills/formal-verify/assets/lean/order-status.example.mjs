// EXAMPLE production module: the single owner of the order status machine.
// In a real repo this file already exists (in any language). It is the one
// place that says which statuses exist, how they are grouped, and which
// transitions are legal. Everything else, including the Lean file, derives from it.

export const STATUSES = ['pending', 'payment_failed', 'paid', 'shipped', 'delivered', 'cancelled', 'refunded']

export const TERMINAL = ['cancelled', 'refunded']
export const RETRYABLE = ['payment_failed']
export const ACTIVE = ['pending', 'paid', 'shipped', 'delivered']

export const TRANSITIONS = {
  pending: ['paid', 'payment_failed', 'cancelled'],
  payment_failed: ['pending', 'cancelled'],
  paid: ['shipped', 'refunded'],
  shipped: ['delivered'],
  delivered: ['refunded'],
  cancelled: [],
  refunded: [],
}

export function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to)
}
