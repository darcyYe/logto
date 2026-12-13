/* eslint-disable @silverhand/fp/no-let, @silverhand/fp/no-mutation -- The active-span switch and per-case span fakes need test-local mutation. */
import { SpanKind } from '@opentelemetry/api';
import Koa from 'koa';
import request from 'supertest';

import { annotateResolvedTenant, koaTraceAnnotator } from '#src/middleware/koa-tracing.js';
import { setDevFeaturesEnabled } from '#src/test-utils/dev-features.js';

import {
  configureEnv,
  createContext,
  createMockSpan,
  setupTracingTest,
} from './koa-tracing.test-utils.js';

const tracing = setupTracingTest();

describe('koaTraceAnnotator() span lifecycle', () => {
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

    expect(tracing.span.attributes['logto.request_id']).toBe('request-id');
    expect(tracing.span.attributes['logto.api_surface']).toBe('experience');
    expect(tracing.span.attributes['http.response.status_code']).toBe(200);
    expect(tracing.span.attributes['http.route']).toBeUndefined();
    expect(tracing.span.updateName).not.toHaveBeenCalled();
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
    expect(tracing.span.setAttribute).not.toHaveBeenCalled();
  });

  it('succeeds without an active span', async () => {
    configureEnv({});
    tracing.getActiveSpan.mockReset();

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
    tracing.span.kind = undefined;

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/');

    expect(tracing.span.setAttribute).not.toHaveBeenCalled();
  });

  it('does not annotate a non-server span', async () => {
    configureEnv({});
    tracing.span.kind = SpanKind.INTERNAL;

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/');

    expect(tracing.span.setAttribute).not.toHaveBeenCalled();
  });

  it('does not annotate a non-recording server span', async () => {
    configureEnv({});
    tracing.span.isRecording.mockReturnValue(false);

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    const response = await request(app.callback()).get('/');

    expect(response.status).toBe(200);
    expect(tracing.span.setAttribute).not.toHaveBeenCalled();
  });

  it('keeps annotating the entry span after the active span changes', async () => {
    configureEnv({});
    const child = createMockSpan();
    let active = tracing.span;
    tracing.getActiveSpan.mockImplementation(() => active as never);

    const app = new Koa();
    app.use(koaTraceAnnotator);
    app.use(async (ctx, next) => {
      active = child;
      annotateResolvedTenant(ctx, 'default', false);
      await next();
      active = tracing.span;
    });
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/api/applications');

    expect(tracing.span.attributes['logto.tenant_id']).toBe('default');
    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
    expect(child.setAttribute).not.toHaveBeenCalled();
  });

  it('does not recapture a server span that appears after the middleware entered', async () => {
    configureEnv({});
    tracing.getActiveSpan.mockReturnValueOnce(null).mockReturnValue(tracing.span);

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

    expect(tracing.span.setAttribute).not.toHaveBeenCalled();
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
      tracing.span.isRecording.mockReturnValue(false);
      annotateResolvedTenant(ctx, 'default', false);
      await next();
    });
    app.use(async (ctx) => {
      ctx.body = 'ok';
    });

    await request(app.callback()).get('/api/applications');

    expect(tracing.span.attributes['logto.request_id']).toBe('request-id');
    expect(tracing.span.attributes['logto.tenant_id']).toBeUndefined();
    expect(tracing.span.attributes['logto.api_surface']).toBeUndefined();
  });

  it('does nothing when called without the tracing middleware', () => {
    configureEnv({});

    annotateResolvedTenant(createContext(), 'default', false);

    expect(tracing.span.setAttribute).not.toHaveBeenCalled();
  });

  it('keeps stable attributes when the tenant helper is called twice', async () => {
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

    expect(tracing.span.attributes['logto.tenant_id']).toBe('default');
    expect(tracing.span.attributes['logto.api_surface']).toBe('management');
    expect(tracing.span.attributes['http.response.status_code']).toBe(200);
    expect(tracing.getActiveSpan).toHaveBeenCalledTimes(1);
  });
});
/* eslint-enable @silverhand/fp/no-let, @silverhand/fp/no-mutation */
