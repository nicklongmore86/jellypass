/**
 * A state file write that failed (GrantStore): the change it was saving is already applied in memory and in effect, and
 * the next write that succeeds saves it. Kept apart so code that reacts to it (household-login.ts) need not import the
 * store. Its message and `code` are the underlying error's.
 */
export class StateNotSavedError extends Error {
  public readonly code: string | undefined;

  public constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'StateNotSavedError';
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}
