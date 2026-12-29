/** Plain-text protocol/concurrency messages shared by server stub and browser adapter. */
export const MESSAGES = {
  badRequest: 'Bad Request',
  badData: 'Bad data',
  notFound: 'Not Found',
  payloadTooLarge: 'Payload too large',
  missingRevisionUpdate:
    'Revision required: this save did not include a repository revision, so it was rejected to avoid overwriting newer work. Your work is still in the editor. Copy your changes if needed, discard the draft, reload the page to load the latest content, then reapply them.',
  invalidRevisionUpdate:
    'Conflict: this save carried an invalid repository revision and was rejected to avoid overwriting newer work. Your work is still in the editor. Copy your changes if needed, discard the draft, reload the page to load the latest content, then reapply them.',
  malformedRevisionUpdate:
    'Conflict: this save carried a malformed repository revision and was rejected to avoid overwriting newer work. Your work is still in the editor. Copy your changes if needed, discard the draft, reload the page to load the latest content, then reapply them.',
  missingRevisionBlob:
    'Revision required: blob requests must include the x-keystatic-revision header obtained from GET /tree.',
  invalidRevisionBlob:
    'Conflict: this blob request carried an invalid repository revision. Reload the page to request blobs from a fresh snapshot.',
  malformedRevisionBlob:
    'Conflict: this blob request carried a malformed repository revision. Reload the page to request blobs from a fresh snapshot.',
  staleRevision: (branch: string, loadedOid: string, currentOid: string) =>
    `Conflict: the branch "${branch}" changed since this page loaded its revision (loaded ${loadedOid.slice(0, 12)}, current ${currentOid.slice(0, 12)}). Your work was NOT saved and is still in the editor. Copy your changes if needed, discard the draft, reload the page to load the latest content, then reapply them.`,
  unknownDraftBase:
    'Conflict: this restored draft has no recorded base revision, so the bridge cannot verify that it is safe to save. Your draft is preserved. Copy your changes if needed, discard the draft, reload the page, then reapply them.',
} as const;
