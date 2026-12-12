import { adminTenantId } from '@logto/schemas';
import { trace, SpanStatusCode } from '@opentelemetry/api';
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
 * Paths that are mounted below the tenant app, mapped to the API surface they represent. The
 * list is ordered from the most specific to the least specific; matching happens on whole path
 * segments so `/apiary` does not match `/api`.
 */
const surfacePrefixes: ReadonlyArray<readonly [string, ApiSurface]> = [
  ['/api/experience', 'experience'],
  ['/api/interaction', 'experience'],
  ['/api/my-account', 'account'],
  ['/api/verifications', 'account'],
  ['/api/status', 'status'],
  ['/api/authn', 'anonymous'],
  ['/api/saml-applications', 'anonymous'],
  ['/api/saml', 'anonymous'],
  ['/api/.well-known', 'well-known'],
  ['/api', 'management'],
  ['/.well-known', 'well-known'],
  ['/oidc', 'oidc'],
  ['/me', 'me'],
  ['/account/callback', 'callback'],
  ['/callback', 'callback'],
  ['/account', 'account'],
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

/**
 * The admin URL can carry a path prefix that is not the admin tenant ID (for example
 * `https://example.com/admin-console`). Pick the longest configured prefix so the surface is
 * resolved against the actual tenant-relative path.
 */
const getAdminPathPrefix = (path: string): string | undefined =>
  EnvSet.values.adminUrlSet
    .deduplicated()
    .map(({ pathname }) => normalizePathname(pathname))
    .filter((prefix) => prefix !== '/' && matchesPrefix(path, prefix))
    .toSorted((left, right) => right.length - left.length)[0];

const stripTenantPrefix = (path: string, tenantId?: string): string => {
  if (!EnvSet.values.isPathBasedMultiTenancy) {
    return path;
  }

  // The tenant did not resolve (404). The first segment is the best available approximation of
  // the tenant prefix; this is only used for the surface label, never for authorization.
  if (!tenantId) {
    return stripFirstSegment(path);
  }

  const adminPathPrefix = getAdminPathPrefix(path);

  if (adminPathPrefix && tenantId === adminTenantId) {
    return stripPrefix(path, adminPathPrefix);
  }

  return stripPrefix(path, `/${tenantId}`);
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
  const path = normalizePathname(stripTenantPrefix(normalizePathname(requestPath), tenantId));

  if (
    EnvSet.values.isDomainBasedMultiTenancy &&
    ctx.status === 204 &&
    (path === '/' || path === '/status')
  ) {
    return 'status';
  }

  return surfacePrefixes.find(([prefix]) => matchesPrefix(path, prefix))?.[1] ?? 'experience';
};

const getResolvedTenantId = (ctx: Context): string | undefined => {
  const { tenantId }: { tenantId?: unknown } = ctx.state;

  return typeof tenantId === 'string' ? tenantId : undefined;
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

const deriveRoute = (ctx: Context, requestPath: string): string | undefined => {
  const route = getRouteTemplate(ctx);

  if (!route) {
    return;
  }

  const mountPath = getMountPath(ctx);
  const fullPath = mountPath ? joinPaths(mountPath, route) : normalizePathname(route);
  const tenantPrefix = getTenantPrefix(mountPath, getResolvedTenantId(ctx));

  if (!tenantPrefix || !mountPath) {
    return fullPath === '/' ? undefined : fullPath;
  }

  const result = shouldStripTenantPrefix(route, requestPath, mountPath, tenantPrefix)
    ? stripPrefix(fullPath, tenantPrefix)
    : fullPath;

  return result === '/' ? undefined : result;
};

const annotateResponse = (ctx: Context, requestPath: string): void => {
  const span = trace.getActiveSpan();

  if (!span?.isRecording()) {
    return;
  }

  const route = deriveRoute(ctx, requestPath);

  if (route) {
    span.setAttribute('http.route', route);
    span.updateName(`${ctx.method} ${route}`);
  }

  span.setAttribute(
    'logto.api_surface',
    resolveSurface(ctx, requestPath, getResolvedTenantId(ctx))
  );

  span.setAttribute('http.response.status_code', ctx.status);

  if (ctx.status >= 500) {
    span.setStatus({ code: SpanStatusCode.ERROR });
  }
};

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

  const span = trace.getActiveSpan();

  if (!span?.isRecording()) {
    return;
  }

  const customDomain = isCustomDomain ? ctx.URL.hostname : undefined;

  // This field is only read by the tracing middleware's `finally`; it is not written when
  // tracing is disabled or the span is not recording.
  ctx.state.tenantId = tenantId;

  span.setAttribute('logto.tenant_id', tenantId);

  if (customDomain) {
    span.setAttribute('logto.custom_domain', customDomain);
  }

  span.setAttribute('logto.api_surface', resolveSurface(ctx, ctx.URL.pathname, tenantId));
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

  const span = trace.getActiveSpan();

  if (!span?.isRecording()) {
    await next();
    return;
  }

  // Capture the original path before koa-mount rewrites `ctx.path`; on an error path koa-mount
  // does not restore it, so the response-time `ctx.path` is not reliable for surface fallback.
  const requestPath = ctx.URL.pathname;

  if (typeof ctx.requestId === 'string') {
    span.setAttribute('logto.request_id', ctx.requestId);
  }

  try {
    await next();
  } finally {
    annotateResponse(ctx, requestPath);
  }
};
