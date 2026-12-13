import { adminTenantId } from '@logto/schemas';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import type { Context, Next } from 'koa';

import { EnvSet } from '#src/env-set/index.js';

type ApiSurface =
  | 'oidc'
  | 'management'
  | 'anonymous'
  | 'well-known'
  | 'me'
  | 'account'
  | 'callback'
  | 'console'
  | 'demo-app'
  | 'device-demo-app'
  | 'experience'
  | 'status';

const wildcardRoutes = new Set(['([^/]*)', '(.+)', '(.*)', '*', '/*']);

/**
 * Anonymous SAML application routes are mounted at
 * `/api/saml-applications/:applicationId/(metadata|callback)`.
 */
const samlApplicationAnonymousPath = /^\/saml-applications\/[^/]+\/(?:metadata|callback)$/i;

/**
 * Paths that are mounted below the tenant app, mapped to the API surface they represent. The
 * list is ordered from the most specific to the least specific; matching happens on whole path
 * segments so `/apiary` does not match `/api`.
 */
const rootSurfacePrefixes: ReadonlyArray<readonly [string, ApiSurface]> = [
  ['/.well-known', 'well-known'],
  ['/oidc', 'oidc'],
  ['/me', 'me'],
  ['/console', 'console'],
  ['/device-demo-app', 'device-demo-app'],
  ['/demo-app', 'demo-app'],
];

const normalizePathname = (pathname: string): string => {
  const normalized = `/${pathname}`.replaceAll(/\/+/g, '/');

  return normalized.length > 1 ? normalized.replaceAll(/\/+$/g, '') : normalized;
};

const joinPaths = (left: string, right: string): string => normalizePathname(`${left}/${right}`);

const matchesPrefix = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}/`);

const stripPrefix = (path: string, prefix: string): string => {
  const normalizedPrefix = normalizePathname(prefix);

  if (normalizedPrefix === '/') {
    return normalizePathname(path);
  }

  if (path === normalizedPrefix) {
    return '/';
  }

  return path.startsWith(`${normalizedPrefix}/`) ? path.slice(normalizedPrefix.length) : path;
};

const stripFirstSegment = (path: string): string => {
  const segments = normalizePathname(path).split('/');

  return normalizePathname(`/${segments.slice(2).join('/')}`);
};

const isEndpointOf = (url: URL, endpoint: URL): boolean => {
  if (url.origin !== endpoint.origin) {
    return false;
  }

  const prefix = normalizePathname(endpoint.pathname);

  return prefix === '/' || matchesPrefix(normalizePathname(url.pathname), prefix);
};

const findEndpoint = (url: URL, endpoints: readonly URL[]): URL | undefined =>
  endpoints.find((endpoint) => isEndpointOf(url, endpoint));

/**
 * Mirror the tenant resolver's path-based endpoint matching order. `getTenantId` checks the
 * first matching endpoint in `urlSet`, which is not necessarily the longest endpoint (for
 * example the local endpoint is `http://localhost:3001/` and the configured endpoint is
 * `http://localhost:3001/prefix`), so the surface resolver must not choose the longest match.
 */
const stripTenantPrefix = (path: string, tenantId: string | undefined, url: URL): string => {
  if (!EnvSet.values.isPathBasedMultiTenancy) {
    return path;
  }

  const adminEndpoint = findEndpoint(url, EnvSet.values.adminUrlSet.deduplicated());

  if (tenantId === adminTenantId && adminEndpoint) {
    const adminPrefix = normalizePathname(adminEndpoint.pathname);

    // An admin endpoint at the origin root is not a path prefix. Do not strip the first path
    // segment in that case; the app receives the original path.
    return adminPrefix === '/' ? path : stripPrefix(path, adminPrefix);
  }

  const endpoint = findEndpoint(url, EnvSet.values.urlSet.deduplicated());
  const endpointPrefix = endpoint ? normalizePathname(endpoint.pathname) : undefined;
  const pathWithoutEndpoint =
    endpointPrefix && endpointPrefix !== '/' ? stripPrefix(path, endpointPrefix) : path;

  // The tenant did not resolve (404). The first segment is the best available approximation of
  // the tenant prefix; this is only used for the surface label, never for authorization.
  if (!tenantId) {
    return stripFirstSegment(pathWithoutEndpoint);
  }

  return stripPrefix(pathWithoutEndpoint, `/${tenantId}`);
};

const getApiSurface = (apiPath: string): ApiSurface => {
  const lowerPath = apiPath.toLowerCase();

  if (matchesPrefix(lowerPath, '/experience') || matchesPrefix(lowerPath, '/interaction')) {
    return 'experience';
  }

  if (matchesPrefix(lowerPath, '/my-account') || matchesPrefix(lowerPath, '/verifications')) {
    return 'account';
  }

  if (matchesPrefix(lowerPath, '/status')) {
    return 'status';
  }

  if (matchesPrefix(lowerPath, '/authn')) {
    return 'anonymous';
  }

  if (samlApplicationAnonymousPath.test(apiPath)) {
    return 'anonymous';
  }

  if (matchesPrefix(lowerPath, '/saml')) {
    return 'anonymous';
  }

  // Only the OpenAPI document itself is public. Nested paths must stay management.
  if (apiPath === '/swagger.json') {
    return 'anonymous';
  }

  if (matchesPrefix(lowerPath, '/.well-known')) {
    return 'well-known';
  }

  return 'management';
};

const getRootSurface = (path: string): ApiSurface => {
  const lowerPath = path.toLowerCase();

  if (matchesPrefix(lowerPath, '/account/callback') || matchesPrefix(lowerPath, '/callback')) {
    return 'callback';
  }

  if (matchesPrefix(path, '/account')) {
    return 'account';
  }

  return (
    rootSurfacePrefixes.find(([prefix]) => matchesPrefix(lowerPath, prefix))?.[1] ?? 'experience'
  );
};

/**
 * Resolve the coarse API surface for an inbound request.
 *
 * The request path is used instead of the matched route because a request rejected by an
 * authentication middleware may not have a route at all. The tenant prefix is removed only for
 * path-based multi-tenancy; a domain-based tenant whose ID happens to be `api` must not turn
 * `/api/applications` into `/applications`.
 */
export const resolveSurface = (
  ctx: Context,
  requestPath: string,
  tenantId?: string
): ApiSurface => {
  const path = normalizePathname(
    stripTenantPrefix(normalizePathname(requestPath), tenantId, ctx.URL)
  );

  if (
    EnvSet.values.isDomainBasedMultiTenancy &&
    ctx.status === 204 &&
    (path === '/' || path === '/status')
  ) {
    return 'status';
  }

  const lowerPath = path.toLowerCase();

  if (lowerPath === '/api' || lowerPath.startsWith('/api/')) {
    return getApiSurface(normalizePathname(path.slice('/api'.length)));
  }

  return getRootSurface(path);
};

const getRouteTemplate = (ctx: Context): string | undefined => {
  const route: unknown = ctx._matchedRoute;

  if (typeof route !== 'string' || wildcardRoutes.has(route) || route.includes('([^/]*)')) {
    return;
  }

  return route;
};

/**
 * Build the normalized route template from the koa-router template and the koa-mount prefix.
 *
 * When a tenant ID is the same as an inner mount path (for example tenant `api` and the
 * management `/api` mount), removing the tenant prefix blindly would drop a meaningful path
 * segment. In that case the original request path tells us whether the matched route itself
 * already carries the mount path (`/callback/:id`) or whether the mount came from an inner
 * koa-mount (`/api/users/:id`).
 */
const shouldStripTenantPrefix = (
  route: string,
  requestPath: string,
  mountPath: string,
  tenantPrefix: string
): boolean => {
  const pathAfterTenant = stripPrefix(normalizePathname(requestPath), tenantPrefix);
  const routeRepeatsMount = matchesPrefix(normalizePathname(route), mountPath);
  const innerMountRepeats = matchesPrefix(pathAfterTenant, mountPath);

  return routeRepeatsMount || !innerMountRepeats;
};

const getMountPath = (ctx: Context): string | undefined => {
  const value: unknown = ctx.mountPath;

  return typeof value === 'string' ? normalizePathname(value) : undefined;
};

const getTenantPrefix = (
  mountPath: string | undefined,
  tenantId: string | undefined
): string | undefined => {
  if (!EnvSet.values.isPathBasedMultiTenancy || !tenantId || mountPath !== `/${tenantId}`) {
    return;
  }

  return `/${tenantId}`;
};

const deriveRoute = (
  ctx: Context,
  requestPath: string,
  tenantId: string | undefined
): string | undefined => {
  const route = getRouteTemplate(ctx);

  if (!route) {
    return;
  }

  const mountPath = getMountPath(ctx);
  const fullPath = mountPath ? joinPaths(mountPath, route) : normalizePathname(route);
  const tenantPrefix = getTenantPrefix(mountPath, tenantId);

  if (!tenantPrefix || !mountPath) {
    return fullPath === '/' ? undefined : fullPath;
  }

  const result = shouldStripTenantPrefix(route, requestPath, mountPath, tenantPrefix)
    ? stripPrefix(fullPath, tenantPrefix)
    : fullPath;

  return result === '/' ? undefined : result;
};

const annotateResponse = (
  ctx: Context,
  span: Span,
  requestPath: string,
  tenantId: string | undefined,
  completed: boolean
): void => {
  if (!span.isRecording()) {
    return;
  }

  const route = deriveRoute(ctx, requestPath, tenantId);

  if (route) {
    span.setAttribute('http.route', route);
    span.updateName(`${ctx.method} ${route}`);
  }

  span.setAttribute('logto.api_surface', resolveSurface(ctx, requestPath, tenantId));

  if (!completed) {
    return;
  }

  span.setAttribute('http.response.status_code', ctx.status);

  if (ctx.status >= 500) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
};

/**
 * The HTTP instrumentation only knows the HTTP verb and path in the Koa middleware chain; the
 * instrumented handler is not the child of a recording span. The standard OTel API does not
 * expose a way to obtain the context's span, so rely on the active span's SDK-specific `kind`
 * field. If it is absent or not a server span, skip annotation instead of guessing.
 */
const getRecordingServerSpan = (): Span | undefined => {
  const span = trace.getActiveSpan();

  if (!span?.isRecording()) {
    return;
  }

  const kind: unknown = Reflect.get(span, 'kind');

  return kind === SpanKind.SERVER ? span : undefined;
};

const requestTraces = new WeakMap<Context, { span: Span; requestPath: string }>();
const resolvedTenantIds = new WeakMap<Context, string>();

/**
 * Annotate the active inbound server span for a resolved tenant. It is called from the tenant
 * middleware after the tenant exists but before `tenant.run()`, so the path is still the original
 * request path and the span has not been ended by the HTTP instrumentation.
 */
export const annotateResolvedTenant = (
  ctx: Context,
  tenantId: string,
  isCustomDomain: boolean
): void => {
  if (!EnvSet.values.isDevFeaturesEnabled) {
    return;
  }

  const requestTrace = requestTraces.get(ctx);

  if (!requestTrace?.span.isRecording()) {
    return;
  }

  const { span, requestPath } = requestTrace;
  const customDomain = isCustomDomain ? ctx.URL.hostname : undefined;

  resolvedTenantIds.set(ctx, tenantId);

  span.setAttribute('logto.tenant_id', tenantId);

  if (customDomain) {
    span.setAttribute('logto.custom_domain', customDomain);
  }

  span.setAttribute('logto.api_surface', resolveSurface(ctx, requestPath, tenantId));
};

/**
 * Inbound tracing middleware. It is mounted after the request ID middleware and before the
 * tenant middleware. It does not create spans or change the response; it only annotates the
 * server span created by the HTTP instrumentation, when one exists.
 */
export const koaTraceAnnotator = async (ctx: Context, next: Next): Promise<void> => {
  if (!EnvSet.values.isDevFeaturesEnabled) {
    await next();
    return;
  }

  const span = getRecordingServerSpan();

  if (!span) {
    await next();
    return;
  }

  // Capture the original path before koa-mount rewrites `ctx.path`; on an error path koa-mount
  // does not restore it, so the response-time `ctx.path` is not reliable for surface fallback.
  const requestPath = ctx.URL.pathname;

  requestTraces.set(ctx, { span, requestPath });

  if (typeof ctx.requestId === 'string') {
    span.setAttribute('logto.request_id', ctx.requestId);
  }

  const completedRequests = new WeakSet<Context>();

  try {
    await next();
    completedRequests.add(ctx);
  } finally {
    const tenantId = resolvedTenantIds.get(ctx);

    requestTraces.delete(ctx);
    resolvedTenantIds.delete(ctx);

    annotateResponse(ctx, span, requestPath, tenantId, completedRequests.has(ctx));
  }
};
