import Koa from 'koa';
import request from 'supertest';

import { koaTraceAnnotator } from '#src/middleware/koa-tracing.js';

import {
  buildApp,
  configureEnv,
  createCallbackRouter,
  createRouter,
  setupTracingTest,
} from './koa-tracing.test-utils.js';

const tracing = setupTracingTest();

describe('koaTraceAnnotator() routing', () => {
  it('records the custom domain only for a resolved custom-domain tenant', async () => {
    configureEnv({});
    const app = buildApp({
      tenantId: 'tenant-1',
      pathBased: false,
      callbackRoutes: createCallbackRouter(),
      isCustomDomain: true,
    });

    await request(app.callback()).get('/callback/github').set('host', 'Tenant.Example.COM:8443');

    expect(tracing.span.attributes['logto.tenant_id']).toBe('tenant-1');
    expect(tracing.span.attributes['logto.custom_domain']).toBe('tenant.example.com');
    expect(tracing.span.attributes['logto.api_surface']).toBe('callback');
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

    expect(tracing.span.attributes['logto.tenant_id']).toBe('api');
    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
    expect(tracing.span.attributes['http.route']).toBe('/api/users/:id');
    expect(tracing.span.updateName).toHaveBeenCalledWith('GET /api/users/:id');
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

    expect(tracing.span.attributes['logto.api_surface']).toBe('callback');
    expect(tracing.span.attributes['http.route']).toBe('/callback/:connectorId');
  });

  it('resolves a path-based tenant named callback without duplicating the prefix', async () => {
    configureEnv({ pathBased: true });
    const app = buildApp({
      tenantId: 'callback',
      pathBased: true,
      callbackRoutes: createCallbackRouter(),
    });

    await request(app.callback()).get('/callback/callback/github');

    expect(tracing.span.attributes['logto.api_surface']).toBe('callback');
    expect(tracing.span.attributes['http.route']).toBe('/callback/:connectorId');
  });

  it('keeps the callback route for a domain-based root callback', async () => {
    configureEnv({ domainBased: true });
    const app = buildApp({
      tenantId: 'tenant-1',
      pathBased: false,
      callbackRoutes: createCallbackRouter(),
    });

    await request(app.callback()).get('/callback/github');

    expect(tracing.span.attributes['logto.tenant_id']).toBe('tenant-1');
    expect(tracing.span.attributes['logto.api_surface']).toBe('callback');
    expect(tracing.span.attributes['http.route']).toBe('/callback/:connectorId');
  });

  it('keeps the api mount for a domain-based tenant named api', async () => {
    configureEnv({ domainBased: true });
    const app = buildApp({
      tenantId: 'api',
      pathBased: false,
      apiRoutes: createRouter(),
    });

    await request(app.callback()).get('/api/applications');

    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
    expect(tracing.span.attributes['http.route']).toBe('/api/applications');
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

    expect(tracing.span.attributes['logto.tenant_id']).toBeUndefined();
    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
  });
});
