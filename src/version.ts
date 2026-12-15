/** Kept equal to package.json (a test checks it). */
export const VERSION = '0.2.0';
/**
 * Version of the `events` JSON stream that ViperTerm reads. Raise it when an event changes shape.
 * 1: ready, source, session, session.end, card.added, card.changed, card.removed.
 */
export const EVENTS_PROTOCOL = 1;
/** Commands other tools may call, so they can check a checkout before they rely on it. */
export const COMMANDS = ['wizard', 'doctor', 'events', 'source', 'feature', 'status', 'wait', 'jump', 'run', 'login', 'version'];
