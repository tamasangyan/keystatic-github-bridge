import { createBridgeRuntime } from './internal/bridge.js';
import { errorResponse } from './internal/http.js';
import { authenticateRequest, enforceRequestBoundary } from './internal/security.js';
import type { BridgeConfig } from './types.js';

/** Route handler signature accepted by Next.js App Router route modules. */
export type NextRouteHandler = (request: Request, context?: unknown) => Promise<Response>;

export interface NextRouteHandlers {
  /** Export as GET from app/api/keystatic/[...path]/route.ts (Node runtime). */
  GET: NextRouteHandler;
  /** Export as POST from app/api/keystatic/[...path]/route.ts (Node runtime). */
  POST: NextRouteHandler;
  /**
   * Returns a 401/403/... Response when the editor request is not allowed, or
   * null when it may proceed. Enforces HTTPS/host/origin and Basic Auth.
   */
  authorizeEditor(request: Request): Promise<Response | null>;
  /**
   * Wraps an editor page or route handler so unauthorized or untrusted
   * requests are rejected before rendering.
   */
  protectEditor<Args extends unknown[]>(
    handler: (request: Request, ...args: Args) => Response | Promise<Response>,
  ): (request: Request, ...args: Args) => Promise<Response>;
}

/**
 * Creates Next.js App Router route handlers for the Node.js runtime. The
 * default route prefix is /api/keystatic; override `config.basePath` if the
 * catch-all route is mounted elsewhere. Edge runtime is not supported.
 */
export function createRouteHandlers(config: BridgeConfig): NextRouteHandlers {
  const runtime = createBridgeRuntime(config, { defaultBasePath: '/api/keystatic' });

  const GET: NextRouteHandler = (request) => runtime.handler(request);
  const POST: NextRouteHandler = (request) => runtime.handler(request);

  const authorizeEditor = async (request: Request): Promise<Response | null> => {
    try {
      enforceRequestBoundary(request, runtime.config, { stateChanging: false });
      await authenticateRequest(request, runtime.config);
      return null;
    } catch (error) {
      return errorResponse(error);
    }
  };

  const protectEditor: NextRouteHandlers['protectEditor'] = (handler) => {
    return async (request, ...args) => {
      const denied = await authorizeEditor(request);
      if (denied !== null) return denied;
      return handler(request, ...args);
    };
  };

  return { GET, POST, authorizeEditor, protectEditor };
}
