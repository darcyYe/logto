/* eslint-disable max-lines, @silverhand/fp/no-let, @silverhand/fp/no-mutation -- The tracing tests share one Koa/koa-mount/koa-router harness and per-case span spy state. */
import { adminTenantId } from '@logto/schemas';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Context } from 'koa';
import Koa from 'koa';
import compose from 'koa-compose';
import mount from 'koa-mount';
import Router from 'koa-router';
import request from 'supertest';

import { EnvSet } from '#src/env-set/index.js';
import {
  annotateResolvedTenant,
  koaTraceAnnotator,
  resolveSurface,
} from '#src/middleware/koa-tracing.js';
import { resetDevFeaturesEnabled, setDevFeaturesEnabled } from '#src/test-utils/dev-features.js';

const { jest } = import.meta;

type MockSpan = {
  attributes: Record<string, unknown>;
  kind: SpanKind | undefined;
  setAttribute: jest.Mock;
  updateName: jest.Mock;
  setStatus: jest.Mock;
  isRecording: jest.Mock;
};

const createMockSpan = (): MockSpan => {
  const attributes: Record<string, unknown> = {};

  return {
    attributes,
    kind: SpanKind.SERVER,
    setAttribute: jest.fn((key: string, value: unknown) => {
      attributes[key] = value;
    }),
    updateName: jest.fn(),
    setStatus: jest.fn(),
    isRecording: jest.fn(() => true),
  };
};

const createContext = (status = 200, url = 'http://localhost:3001/'): Context => {
  const context = {
    status,
    URL: new URL(url),
  };

  return context as unknown as Context;
};

const initialEnv = {
  isPathBasedMultiTenancy: EnvSet.values.isPathBasedMultiTenancy,
  isDomainBasedMultiTenancy: EnvSet.values.isDomainBasedMultiTenancy,
  urlSet: EnvSet.values.urlSet,
  adminUrlSet: EnvSet.values.adminUrlSet,
};

const configureEnv = ({
  pathBased = false,
  domainBased = false,
}: {
  pathBased?: boolean;
  domainBased?: boolean;
}) => {
  Reflect.set(EnvSet.values, 'isPathBasedMultiTenancy', pathBased);
  Reflect.set(EnvSet.values, 'isDomainBasedMultiTenancy', domainBased);
};

const setUrlSet = (urls: string[]) => {
  Reflect.set(EnvSet.values, 'urlSet', {
    deduplicated: () => urls.map((url) => new URL(url)),
  });
};

const setAdminUrlSet = (urls: string[]) => {
  Reflect.set(EnvSet.values, 'adminUrlSet', {
    deduplicated: () => urls.map((url) => new URL(url)),
  });
};

let span: MockSpan;
let getActiveSpan: jest.SpyInstance;

beforeEach(() => {
  span = createMockSpan();
  getActiveSpan = jest.spyOn(trace, 'getActiveSpan').mockReturnValue(span as never);
});

afterEach(() => {
  getActiveSpan.mockRestore();
  resetDevFeaturesEnabled();
  Reflect.set(EnvSet.values, 'isPathBasedMultiTenancy', initialEnv.isPathBasedMultiTenancy);
  Reflect.set(EnvSet.values, 'isDomainBasedMultiTenancy', initialEnv.isDomainBasedMultiTenancy);
  Reflect.set(EnvSet.values, 'urlSet', initialEnv.urlSet);
  Reflect.set(EnvSet.values, 'adminUrlSet', initialEnv.adminUrlSet);
});

const createRouter = () => {
  const router = new Router();
  router.get('/users/:id', (ctx) => {
    ctx.body = 'ok';
  });
  router.get('/applications', (ctx) => {
    ctx.body = 'ok';
  });

  return router;
};

const createCallbackRouter = () => {
  const router = new Router();
  router.get('/callback/:connectorId', (ctx) => {
    ctx.body = 'ok';
  });

  return router;
};

const buildApp = ({
  tenantId,
  pathBased,
  apiRoutes,
  callbackRoutes,
  isCustomDomain = false,
}: {
  tenantId: string;
  pathBased: boolean;
  apiRoutes?: Router;
  callbackRoutes?: Router;
  isCustomDomain?: boolean;
}) => {
  const app = new Koa();
  app.use(async (ctx, next) => {
    ctx.requestId = 'request-id';
    await next();
  });
  app.use(koaTraceAnnotator);
  app.use(async (ctx, next) => {
    annotateResolvedTenant(ctx, tenantId, isCustomDomain);
    await next();
  });

  const tenantApp = new Koa();
  const tenantMiddleware = compose(tenantApp.middleware);

  if (apiRoutes) {
    tenantApp.use(mount('/api', apiRoutes.routes()));
  }

  if (callbackRoutes) {
    tenantApp.use(callbackRoutes.routes());
  }

  if (pathBased) {
    app.use(mount(`/${tenantId}`, tenantMiddleware));
  } else {
    app.use(tenantMiddleware);
  }

  return app;
};

describe('resolveSurface()', () => {
  it.each([
    ['/api/applications', 'management'],
    ['/api', 'management'],
    ['/API', 'management'],
    ['/apiary', 'experience'],
    ['/api/experience/login', 'experience'],
    ['/api/interaction/foo', 'experience'],
    ['/api/my-account', 'account'],
    ['/api/verifications', 'account'],
    ['/api/status', 'status'],
    ['/API/STATUS', 'status'],
    ['/api/authn', 'anonymous'],
    ['/api/saml', 'anonymous'],
    ['/api/saml/foo', 'anonymous'],
    ['/api/saml-applications', 'management'],
    ['/api/saml-applications/app1/metadata', 'anonymous'],
    ['/api/saml-applications/app1/callback', 'anonymous'],
    ['/api/saml-applications/app1/metadata/extra', 'management'],
    ['/api/swagger.json', 'anonymous'],
    ['/API/SWAGGER.JSON', 'management'],
    ['/api/swagger.json/extra', 'management'],
    ['/api/.well-known', 'well-known'],
    ['/.well-known/openid-configuration', 'well-known'],
    ['/oidc/token', 'oidc'],
    ['/me', 'me'],
    ['/account/callback', 'callback'],
    ['/ACCOUNT/CALLBACK', 'callback'],
    ['/account', 'account'],
    ['/ACCOUNT', 'experience'],
    ['/account/settings', 'account'],
    ['/callback/github', 'callback'],
    ['/CALLBACK/github', 'callback'],
    ['/console', 'console'],
    ['/CONSOLE', 'console'],
    ['/demo-app', 'demo-app'],
    ['/device-demo-app', 'device-demo-app'],
    ['/', 'experience'],
    ['/sign-in', 'experience'],
  ])('maps %s to %s', (path, surface) => {
    configureEnv({});
    expect(resolveSurface(createContext(), path)).toBe(surface);
  });

  it('removes the tenant prefix only for path-based multi-tenancy', () => {
    configureEnv({ pathBased: true });

    expect(resolveSurface(createContext(), '/api/api/applications', 'api')).toBe('management');
    expect(resolveSurface(createContext(), '/api/applications', 'api')).toBe('experience');
    expect(resolveSurface(createContext(), '/callback/api/applications', 'callback')).toBe(
      'management'
    );
    expect(resolveSurface(createContext(), '/tenant-x/api/applications')).toBe('management');
  });

  it('does not remove the tenant prefix for a domain-based tenant named api', () => {
    configureEnv({ domainBased: true });

    expect(resolveSurface(createContext(), '/api/applications', 'api')).toBe('management');
    expect(resolveSurface(createContext(), '/api/experience', 'api')).toBe('experience');
  });

  it('uses the status surface for the domain-based health shortcut only', () => {
    configureEnv({ domainBased: true });

    expect(resolveSurface(createContext(204), '/status')).toBe('status');
    expect(resolveSurface(createContext(204), '/')).toBe('status');
    expect(resolveSurface(createContext(200), '/status')).toBe('experience');
  });

  it('strips the configured endpoint before the tenant prefix', () => {
    configureEnv({ pathBased: true });
    setUrlSet(['http://localhost:3001/prefix']);

    expect(
      resolveSurface(
        createContext(200, 'http://localhost:3001/prefix/tenant-1/api/status'),
        '/prefix/tenant-1/api/status',
        'tenant-1'
      )
    ).toBe('status');
  });

  it('uses the first matching endpoint, not the longest one', () => {
    configureEnv({ pathBased: true });
    setUrlSet(['http://localhost:3001/prefix', 'http://localhost:3001/prefix/tenant-1/api']);

    expect(
      resolveSurface(
        createContext(200, 'http://localhost:3001/prefix/tenant-1/api/status'),
        '/prefix/tenant-1/api/status',
        'tenant-1'
      )
    ).toBe('status');
  });

  it('strips an admin endpoint path prefix once', () => {
    configureEnv({ pathBased: true });
    setAdminUrlSet(['http://localhost:3001/admin']);

    expect(
      resolveSurface(
        createContext(200, 'http://localhost:3001/admin/api/status'),
        '/admin/api/status',
        adminTenantId
      )
    ).toBe('status');
    expect(
      resolveSurface(
        createContext(200, 'http://localhost:3001/admin/admin/api'),
        '/admin/admin/api',
        adminTenantId
      )
    ).toBe('experience');
  });

  it('does not strip a root admin endpoint as a path prefix', () => {
    configureEnv({ pathBased: true });
    setAdminUrlSet(['http://localhost:3001/']);

    expect(
      resolveSurface(
        createContext(200, 'http://localhost:3001/admin/api'),
        '/admin/api',
        adminTenantId
      )
    ).toBe('experience');
  });
});

describe('koaTraceAnnotator()', () => {
  it('annotates request ID and the surface without a matched route', async () => {
    configureEnv({});

    const app = new Koa();
    app.use(async (ctx, next) => {
      ctx.requestId = 'request-id';
      await next();
    });
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/');

    expect(span.attributes['logto.request_id']).toBe('request-id');
    expect(span.attributes['logto.api_surface']).toBe('experience');
    expect(span.attributes['http.response.status_code']).toBe(200);
    expect(span.attributes['http.route']).toBeUndefined();
    expect(span.updateName).not.toHaveBeenCalled();
  });

  it('keeps the original path for the surface when auth throws before a route', async () => {
    configureEnv({});

    const app = new Koa();
    app.silent = true;
    app.use(async (ctx, next) => {
      ctx.requestId = 'request-id';
      await next();
    });
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      annotateResolvedTenant(ctx, 'default', false);
      await next();
    });
    app.use(
      mount('/api', async (ctx) => {
        ctx.throw(401);
      })
    );

    const response = await request(app.callback()).get('/api/applications');

    expect(response.status).toBe(401);
    expect(span.attributes['logto.api_surface']).toBe('management');
    expect(span.attributes['http.route']).toBeUndefined();
    expect(span.attributes['http.response.status_code']).toBeUndefined();
    expect(span.setStatus).not.toHaveBeenCalled();
    expect(span.updateName).not.toHaveBeenCalled();
  });

  it('records the status for a 401 caught by an inner error handler', async () => {
    configureEnv({});

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      annotateResolvedTenant(ctx, 'default', false);
      try {
        await next();
      } catch {
        ctx.status = 401;
      }
    });
    app.use(async (ctx) => {
      ctx.throw(401);
    });

    const response = await request(app.callback()).get('/api/applications');

    expect(response.status).toBe(401);
    expect(span.attributes['logto.api_surface']).toBe('management');
    expect(span.attributes['http.response.status_code']).toBe(401);
    expect(span.setStatus).not.toHaveBeenCalled();
  });

  it('marks server errors on the span in the response-time hook', async () => {
    configureEnv({});

    const app = new Koa();
    app.use(async (ctx, next) => {
      ctx.requestId = 'request-id';
      await next();
    });
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.status = 503;
    });

    await request(app.callback()).get('/');

    expect(span.attributes['http.response.status_code']).toBe(503);
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });
  });

  it('does nothing when the dev feature is disabled', async () => {
    setDevFeaturesEnabled(false);

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      annotateResolvedTenant(ctx, 'default', false);
      await next();
    });
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    const response = await request(app.callback()).get('/');

    expect(response.status).toBe(200);
    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('succeeds without an active span', async () => {
    configureEnv({});
    getActiveSpan.mockReset();

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    const response = await request(app.callback()).get('/');

    expect(response.status).toBe(200);
  });

  it('does not annotate a span without a server kind', async () => {
    configureEnv({});
    span.kind = undefined;

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/');

    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('does not annotate a non-server span', async () => {
    configureEnv({});
    span.kind = SpanKind.INTERNAL;

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/');

    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('does not recapture a server span that appears after the middleware entered', async () => {
    configureEnv({});
    getActiveSpan.mockReturnValueOnce(null).mockReturnValue(span);

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      annotateResolvedTenant(ctx, 'default', false);
      await next();
    });
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/api/applications');

    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('does not annotate a tenant after the entry span ended', async () => {
    configureEnv({});

    const app = new Koa();
    app.use(async (ctx, next) => {
      ctx.requestId = 'request-id';
      await next();
    });
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      span.isRecording.mockReturnValue(false);
      annotateResolvedTenant(ctx, 'default', false);
      await next();
    });
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/api/applications');

    expect(span.attributes['logto.request_id']).toBe('request-id');
    expect(span.attributes['logto.tenant_id']).toBeUndefined();
    expect(span.attributes['logto.api_surface']).toBeUndefined();
  });

  it('does nothing when called without the tracing middleware', () => {
    configureEnv({});

    annotateResolvedTenant(createContext(), 'default', false);

    expect(span.setAttribute).not.toHaveBeenCalled();
  });

  it('records the custom domain only for a resolved custom-domain tenant', async () => {
    configureEnv({});
    const app = buildApp({
      tenantId: 'tenant-1',
      pathBased: false,
      callbackRoutes: createCallbackRouter(),
      isCustomDomain: true,
    });

    await request(app.callback()).get('/callback/github').set('host', 'tenant.example.com');

    expect(span.attributes['logto.tenant_id']).toBe('tenant-1');
    expect(span.attributes['logto.custom_domain']).toBe('tenant.example.com');
    expect(span.attributes['logto.api_surface']).toBe('callback');
  });

  it('resolves tenant and inner mount prefixes for a path-based tenant named api', async () => {
    configureEnv({ pathBased: true });
    const app = buildApp({
      tenantId: 'api',
      pathBased: true,
      apiRoutes: createRouter(),
      callbackRoutes: createCallbackRouter(),
    });

    await request(app.callback()).get('/api/api/users/abc');

    expect(span.attributes['logto.tenant_id']).toBe('api');
    expect(span.attributes['logto.api_surface']).toBe('management');
    expect(span.attributes['http.route']).toBe('/api/users/:id');
    expect(span.updateName).toHaveBeenCalledWith('GET /api/users/:id');
  });

  it('does not let an inner api mount eat a tenant callback path', async () => {
    configureEnv({ pathBased: true });
    const app = buildApp({
      tenantId: 'api',
      pathBased: true,
      apiRoutes: createRouter(),
      callbackRoutes: createCallbackRouter(),
    });

    await request(app.callback()).get('/api/callback/github');

    expect(span.attributes['logto.api_surface']).toBe('callback');
    expect(span.attributes['http.route']).toBe('/callback/:connectorId');
  });

  it('resolves a path-based tenant named callback without duplicating the prefix', async () => {
    configureEnv({ pathBased: true });
    const app = buildApp({
      tenantId: 'callback',
      pathBased: true,
      callbackRoutes: createCallbackRouter(),
    });

    await request(app.callback()).get('/callback/callback/github');

    expect(span.attributes['logto.api_surface']).toBe('callback');
    expect(span.attributes['http.route']).toBe('/callback/:connectorId');
  });

  it('keeps the callback route for a domain-based root callback', async () => {
    configureEnv({ domainBased: true });
    const app = buildApp({
      tenantId: 'tenant-1',
      pathBased: false,
      callbackRoutes: createCallbackRouter(),
    });

    await request(app.callback()).get('/callback/github');

    expect(span.attributes['logto.tenant_id']).toBe('tenant-1');
    expect(span.attributes['logto.api_surface']).toBe('callback');
    expect(span.attributes['http.route']).toBe('/callback/:connectorId');
  });

  it('keeps the api mount for a domain-based tenant named api', async () => {
    configureEnv({ domainBased: true });
    const app = buildApp({
      tenantId: 'api',
      pathBased: false,
      apiRoutes: createRouter(),
    });

    await request(app.callback()).get('/api/applications');

    expect(span.attributes['logto.api_surface']).toBe('management');
    expect(span.attributes['http.route']).toBe('/api/applications');
  });

  it('does not annotate tenant attributes for an unresolved path-based tenant', async () => {
    configureEnv({ pathBased: true });

    const app = new Koa();
    app.use(async (ctx, next) => {
      ctx.requestId = 'request-id';
      await next();
    });
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.status = 404;
    });

    await request(app.callback()).get('/tenant-x/api/applications');

    expect(span.attributes['logto.tenant_id']).toBeUndefined();
    expect(span.attributes['logto.api_surface']).toBe('management');
  });

  it('annotates the same span exactly once per request', async () => {
    configureEnv({});

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      annotateResolvedTenant(ctx, 'default', false);
      annotateResolvedTenant(ctx, 'default', false);
      await next();
    });
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/api/applications');

    expect(span.attributes['logto.tenant_id']).toBe('default');
    expect(span.attributes['logto.api_surface']).toBe('management');
    expect(span.attributes['http.response.status_code']).toBe(200);
  });
});
/* eslint-enable max-lines, @silverhand/fp/no-let, @silverhand/fp/no-mutation */
