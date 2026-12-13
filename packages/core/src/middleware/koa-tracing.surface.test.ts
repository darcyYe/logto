import { adminTenantId } from '@logto/schemas';

import { resolveSurface } from '#src/middleware/koa-tracing.js';

import {
  configureEnv,
  createContext,
  setAdminUrlSet,
  setUrlSet,
  setupTracingTest,
} from './koa-tracing.test-utils.js';

setupTracingTest();

describe('resolveSurface()', () => {
  it.each([
    ['/api/applications', 'management'],
    ['/api', 'management'],
    ['/API', 'experience'],
    ['/apiary', 'experience'],
    ['/api/experience/login', 'experience'],
    ['/api/interaction/foo', 'experience'],
    ['/api/my-account', 'account'],
    ['/api/verifications', 'account'],
    ['/api/status', 'status'],
    ['/api/STATUS', 'status'],
    ['/API/STATUS', 'experience'],
    ['/api/authn', 'anonymous'],
    ['/api/saml', 'anonymous'],
    ['/api/saml/foo', 'anonymous'],
    ['/api/saml-applications', 'management'],
    ['/api/saml-applications/app1/metadata', 'anonymous'],
    ['/api/saml-applications/app1/callback', 'anonymous'],
    ['/api/SAML-Applications/app1/metadata', 'anonymous'],
    ['/api/saml-applications/app1/metadata/extra', 'management'],
    ['/api/swagger.json', 'anonymous'],
    ['/api/SWAGGER.JSON', 'anonymous'],
    ['/API/SWAGGER.JSON', 'experience'],
    ['/api/My-Account', 'account'],
    ['/api/swagger.json/extra', 'management'],
    ['/api/.well-known', 'well-known'],
    ['/.well-known/openid-configuration', 'well-known'],
    ['/oidc/token', 'oidc'],
    ['/OIDC/token', 'experience'],
    ['/me', 'me'],
    ['/account/callback', 'callback'],
    ['/ACCOUNT/CALLBACK', 'callback'],
    ['/account', 'account'],
    ['/ACCOUNT', 'experience'],
    ['/account/settings', 'account'],
    ['/callback/github', 'callback'],
    ['/CALLBACK/github', 'callback'],
    ['/console', 'console'],
    ['/CONSOLE', 'experience'],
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

  it('strips a matched admin endpoint even when the tenant failed to load', () => {
    configureEnv({ pathBased: true });
    setAdminUrlSet(['http://localhost:3001/admin']);

    expect(
      resolveSurface(
        createContext(200, 'http://localhost:3001/admin/api/status'),
        '/admin/api/status'
      )
    ).toBe('status');
  });
});
