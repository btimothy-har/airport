/** A row's life: it is claimed before `at + DELIVERY_MS` or never. */
export const DELIVERY_MS = 5000;
/** The sender's extra wait for a row the session claimed. */
export const GRACE_MS = 5000;
/** How long the drain waits on an idle hand-off before the drain ends; it settles nothing, and the drain claims no row until the hand-off's entry ends (a late `message_start`, a rejection, `LINGER_MS` or shutdown). */
export const ACCEPT_MS = 2000;
/** How long after the call an idle hand-off can still be settled `delivered` by a late `message_start`: past it no sender is still waiting on the row. */
export const LINGER_MS = DELIVERY_MS + GRACE_MS;
