/** Another live process holds a single-owner lease. During a replacement that
 * is the expected answer: the new process stands by and takes the lease over
 * once the old one has let it go. Every other start failure stays a failure. */
export class NativeLeaseHeldError extends Error {}

/** The longest a standing-by owner waits between two tries for its lease: the
 * work it owns is paused while nobody holds it. */
export const STANDBY_RETRY_MAX_MILLIS = 1000;
