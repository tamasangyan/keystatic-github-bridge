import { normalizeConfig, type NormalizedConfig } from './config.js';
import { FilesystemBackend } from './dev-filesystem-backend.js';
import { BridgeError } from './errors.js';
import { GitHubBackend } from './github/backend.js';
import { errorResponse, methodNotAllowed } from './http.js';
import { BridgeProtocol } from './protocol.js';
import { authenticateRequest, enforceRequestBoundary } from './security.js';
import type { BridgeHandler } from '../types.js';
import type { RepositoryBackend } from './backend.js';

export interface BridgeRuntime {
  readonly handler: BridgeHandler;
  readonly config: NormalizedConfig;
}

function relativePathname(requestUrl: string, basePath: string): string {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    throw new BridgeError(400, 'bad_request', 'The request URL is invalid.');
  }
  const pathname = url.pathname;
  if (basePath === '') return pathname;
  if (pathname === basePath) return '/';
  if (!pathname.startsWith(`${basePath}/`)) {
    throw new BridgeError(404, 'not_found', 'The requested endpoint was not found.');
  }
  return pathname.slice(basePath.length);
}

export function createBridgeRuntime(
  userConfig: unknown,
  options: { readonly defaultBasePath: string },
): BridgeRuntime {
  const config = normalizeConfig(userConfig, options);
  const backend: RepositoryBackend =
    config.backendKind === 'github'
      ? new GitHubBackend(config)
      : new FilesystemBackend(config.filesystemRoot as string, config.limits);
  const protocol = new BridgeProtocol(config, backend);
  const basePath = config.basePath;

  const handler: BridgeHandler = async (request: Request): Promise<Response> => {
    try {
      const method = request.method.toUpperCase();
      const stateChanging = method !== 'GET' && method !== 'HEAD';
      enforceRequestBoundary(request, config, { stateChanging });
      await authenticateRequest(request, config);
      const relative = relativePathname(request.url, basePath);

      if (relative === '/tree') {
        if (method !== 'GET') return methodNotAllowed('GET');
        return await protocol.handleTree(request);
      }

      if (relative === '/update') {
        if (method !== 'POST') return methodNotAllowed('POST');
        return await protocol.handleUpdate(request);
      }

      if (relative.startsWith('/blob/')) {
        if (method !== 'GET') return methodNotAllowed('GET');
        const remainder = relative.slice('/blob/'.length);
        const slashIndex = remainder.indexOf('/');
        if (slashIndex <= 0 || slashIndex === remainder.length - 1) {
          throw new BridgeError(400, 'invalid_path', 'The blob request path is invalid.');
        }
        const blobSha = remainder.slice(0, slashIndex);
        const rawPath = remainder.slice(slashIndex + 1);
        return await protocol.handleBlob(request, blobSha, rawPath);
      }

      throw new BridgeError(404, 'not_found', 'The requested endpoint was not found.');
    } catch (error) {
      return errorResponse(error);
    }
  };

  return { handler, config };
}
