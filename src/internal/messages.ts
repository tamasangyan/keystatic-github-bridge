/** User-facing concurrency messages shared by the server and the browser client. */
export const CONFLICT_MESSAGE =
  'Conflict: the branch changed since this edit began, so the save was blocked. Your work was NOT saved and is still in the editor. Copy your changes if needed, discard the draft, reload the editor to load the latest content, then reapply them.';

export const UNKNOWN_DRAFT_BASE_MESSAGE =
  'Conflict: this restored draft has no recorded base revision, so the bridge cannot verify that it is safe to save. Your draft is preserved. Copy your changes if needed, discard the draft, reload the page, then reapply them.';
