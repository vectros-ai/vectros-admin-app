/**
 * Lifecycle statuses of an app context whose asynchronous teardown is under way or done. Such a context takes no
 * new keys and no edits.
 */
export const TEARDOWN_STATUSES: ReadonlySet<string> = new Set(['purging', 'deleted']);
