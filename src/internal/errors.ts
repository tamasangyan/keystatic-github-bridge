/** Configuration errors are thrown synchronously by createBridge()/createRouteHandlers(). */
export class BridgeConfigError extends Error {
  readonly code: string;

  constructor(message: string, code = 'invalid_config') {
    super(message);
    this.name = 'BridgeConfigError';
    this.code = code;
  }
}

export type BridgeErrorCode =
  | 'auth_unavailable'
  | 'bad_request'
  | 'blob_not_found'
  | 'blob_too_large'
  | 'branch_protected'
  | 'commit_not_applied'
  | 'commit_outcome_unknown'
  | 'csrf_rejected'
  | 'empty_update'
  | 'forbidden_origin'
  | 'github_auth_failed'
  | 'github_permission_denied'
  | 'github_rate_limited'
  | 'github_request_rejected'
  | 'github_resource_not_found'
  | 'github_timeout'
  | 'github_unavailable'
  | 'host_mismatch'
  | 'https_required'
  | 'internal_error'
  | 'invalid_github_response'
  | 'invalid_json'
  | 'invalid_path'
  | 'invalid_payload'
  | 'invalid_revision'
  | 'invalid_update'
  | 'limit_exceeded'
  | 'method_not_allowed'
  | 'not_found'
  | 'path_not_allowed'
  | 'payload_too_large'
  | 'repository_tree_too_large'
  | 'request_cancelled'
  | 'result_tree_unavailable'
  | 'revision_conflict'
  | 'revision_not_found'
  | 'revision_required'
  | 'snapshot_changed'
  | 'snapshot_not_found'
  | 'unauthorized'
  | 'unsupported_media_type'
  | 'unsupported_repository_entry';

export interface BridgeErrorOptions {
  readonly retryable?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Internal request error. Its message is always safe to return to a client:
 * it must never contain credentials, raw upstream errors, or request payloads.
 */
export class BridgeError extends Error {
  readonly status: number;
  readonly code: BridgeErrorCode;
  readonly retryable: boolean;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    status: number,
    code: BridgeErrorCode,
    message: string,
    options: BridgeErrorOptions = {},
  ) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.headers = options.headers ?? {};
  }
}
