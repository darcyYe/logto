/* eslint-disable @silverhand/fp/no-mutation -- These status-path tests set Koa response fields directly. */
import { SpanStatusCode } from '@opentelemetry/api';
import Koa from 'koa';
import mount from 'koa-mount';
import request from 'supertest';

import { annotateResolvedTenant, koaTraceAnnotator } from '#src/middleware/koa-tracing.js';

import { configureEnv, setupTracingTest } from './koa-tracing.test-utils.js';

const tracing = setupTracingTest();

describe('koaTraceAnnotator() status handling', () => {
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
    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
    expect(tracing.span.attributes['http.route']).toBeUndefined();
    expect(tracing.span.attributes['http.response.status_code']).toBeUndefined();
    expect(tracing.span.setStatus).not.toHaveBeenCalled();
    expect(tracing.span.updateName).not.toHaveBeenCalled();
  });

  it('does not write 500 status when a later throw changes the response to 401', async () => {
    configureEnv({});

    const app = new Koa();
    app.silent = true;
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.status = 500;
      ctx.throw(401);
    });

    const response = await request(app.callback()).get('/api/applications');

    expect(response.status).toBe(401);
    expect(tracing.span.attributes['http.response.status_code']).toBeUndefined();
    expect(tracing.span.setStatus).not.toHaveBeenCalled();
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
    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
    expect(tracing.span.attributes['http.response.status_code']).toBe(401);
    expect(tracing.span.setStatus).not.toHaveBeenCalled();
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

    expect(tracing.span.attributes['http.response.status_code']).toBe(503);
    expect(tracing.span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.ERROR });
  });

  it('annotates the domain health shortcut without tenant or route', async () => {
    configureEnv({ domainBased: true });

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.status = 204;
    });

    await request(app.callback()).get('/status');

    expect(tracing.span.attributes['logto.api_surface']).toBe('status');
    expect(tracing.span.attributes['http.response.status_code']).toBe(204);
    expect(tracing.span.attributes['logto.tenant_id']).toBeUndefined();
    expect(tracing.span.attributes['http.route']).toBeUndefined();
  });
});
/* eslint-enable @silverhand/fp/no-mutation */
