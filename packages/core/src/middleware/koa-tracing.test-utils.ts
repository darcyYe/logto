/* eslint-disable @silverhand/fp/no-let, @silverhand/fp/no-mutation -- The shared test fixture keeps a per-case span spy and restores environment state. */
import { SpanKind, trace } from '@opentelemetry/api';
import type { Optional } from '@silverhand/essentials';
import type { Context } from 'koa';
import Koa from 'koa';
import compose from 'koa-compose';
import mount from 'koa-mount';
import Router from 'koa-router';

import { EnvSet } from '#src/env-set/index.js';
import { annotateResolvedTenant, koaTraceAnnotator } from '#src/middleware/koa-tracing.js';
import { resetDevFeaturesEnabled } from '#src/test-utils/dev-features.js';

const { jest } = import.meta;

type MockSpan = {
  attributes: Record<string, unknown>;
  kind: Optional<SpanKind>;
  setAttribute: jest.Mock;
  updateName: jest.Mock;
  setStatus: jest.Mock;
  isRecording: jest.Mock;
};

export const createMockSpan = (): MockSpan => {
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

export const createContext = (status = 200, url = 'http://localhost:3001/'): Context => {
  const context = {
    status,
    URL: new URL(url),
  };

  // eslint-disable-next-line no-restricted-syntax -- The test context only needs status and URL.
  return context as unknown as Context;
};

const initialEnv = {
  isPathBasedMultiTenancy: EnvSet.values.isPathBasedMultiTenancy,
  isDomainBasedMultiTenancy: EnvSet.values.isDomainBasedMultiTenancy,
  urlSet: EnvSet.values.urlSet,
  adminUrlSet: EnvSet.values.adminUrlSet,
};

export const configureEnv = ({
  pathBased = false,
  domainBased = false,
}: {
  pathBased?: boolean;
  domainBased?: boolean;
}) => {
  Reflect.set(EnvSet.values, 'isPathBasedMultiTenancy', pathBased);
  Reflect.set(EnvSet.values, 'isDomainBasedMultiTenancy', domainBased);
};

export const setUrlSet = (urls: string[]) => {
  Reflect.set(EnvSet.values, 'urlSet', {
    deduplicated: () => urls.map((url) => new URL(url)),
  });
};

export const setAdminUrlSet = (urls: string[]) => {
  Reflect.set(EnvSet.values, 'adminUrlSet', {
    deduplicated: () => urls.map((url) => new URL(url)),
  });
};

let span: MockSpan;
let getActiveSpan: jest.SpyInstance;

export const setupTracingTest = () => {
  beforeEach(() => {
    span = createMockSpan();
    // eslint-disable-next-line no-restricted-syntax -- The mock span only implements the fields used by tracing.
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

  return {
    get span() {
      return span;
    },
    get getActiveSpan() {
      return getActiveSpan;
    },
  };
};

export const createRouter = () => {
  const router = new Router();
  router.get('/users/:id', (ctx) => {
    ctx.body = 'ok';
  });
  router.get('/applications', (ctx) => {
    ctx.body = 'ok';
  });

  return router;
};

export const createCallbackRouter = () => {
  const router = new Router();
  router.get('/callback/:connectorId', (ctx) => {
    ctx.body = 'ok';
  });

  return router;
};

export const buildApp = ({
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
/* eslint-enable @silverhand/fp/no-let, @silverhand/fp/no-mutation */
