import { Controller, Get, Post, Body } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { configureApp, isCorsOriginAllowed, parseAllowedOrigins } from './app.bootstrap.js';

@Controller('health')
class DummyHealthController {
  @Get()
  check() {
    return { status: 'ok' };
  }

  @Post('echo')
  echo(@Body() body: Record<string, unknown>) {
    return { received: body };
  }
}

async function createConfiguredTestApp(env: { NODE_ENV: string; WEB_ORIGIN?: string }) {
  const moduleRef = await Test.createTestingModule({
    controllers: [DummyHealthController],
  }).compile();

  const app = moduleRef.createNestApplication();
  const config = {
    get: <T = unknown>(key: string): T | undefined => {
      if (key === 'NODE_ENV') return env.NODE_ENV as unknown as T;
      if (key === 'WEB_ORIGIN') return env.WEB_ORIGIN as unknown as T;
      return undefined;
    },
  };

  const result = configureApp(app, config);
  await app.init();
  return { app, result };
}

describe('App Bootstrap — Swagger & CORS Security', () => {
  describe('Origin helpers', () => {
    it('parses comma-separated WEB_ORIGIN entries cleanly', () => {
      expect(parseAllowedOrigins('https://mycashflo.vercel.app, https://app.mycashflo.com ')).toEqual([
        'https://mycashflo.vercel.app',
        'https://app.mycashflo.com',
      ]);
      expect(parseAllowedOrigins(undefined)).toEqual(['http://localhost:5173']);
    });

    it('rejects localhost lookalike domains even in development', () => {
      expect(
        isCorsOriginAllowed('http://localhost:5173', ['https://mycashflo.vercel.app'], false),
      ).toBe(true);
      expect(
        isCorsOriginAllowed(
          'http://localhost:5173.evil.example',
          ['https://mycashflo.vercel.app'],
          false,
        ),
      ).toBe(false);
      expect(
        isCorsOriginAllowed('http://localhost:5173', ['https://mycashflo.vercel.app'], true),
      ).toBe(false);
    });
  });

  describe('Swagger exposure', () => {
    it('registers and serves Swagger UI & OpenAPI JSON in development', async () => {
      const { app, result } = await createConfiguredTestApp({
        NODE_ENV: 'development',
        WEB_ORIGIN: 'http://localhost:5173',
      });

      try {
        expect(result.swaggerEnabled).toBe(true);
        const docsJsonRes = await request(app.getHttpServer()).get('/api/docs-json');
        expect(docsJsonRes.status).toBe(200);
        expect(docsJsonRes.body?.info?.title).toBe('myCashflo API');

        const docsUiRes = await request(app.getHttpServer()).get('/api/docs');
        expect([200, 301]).toContain(docsUiRes.status);
      } finally {
        await app.close();
      }
    });

    it('does not register or expose Swagger UI or OpenAPI JSON when NODE_ENV=production', async () => {
      const { app, result } = await createConfiguredTestApp({
        NODE_ENV: 'production',
        WEB_ORIGIN: 'https://mycashflo.vercel.app',
      });

      try {
        expect(result.swaggerEnabled).toBe(false);
        expect(result.isProduction).toBe(true);

        const docsRes = await request(app.getHttpServer()).get('/api/docs');
        expect(docsRes.status).toBe(404);

        const docsSlashRes = await request(app.getHttpServer()).get('/api/docs/');
        expect(docsSlashRes.status).toBe(404);

        const docsJsonRes = await request(app.getHttpServer()).get('/api/docs-json');
        expect(docsJsonRes.status).toBe(404);
      } finally {
        await app.close();
      }
    });
  });

  describe('CORS origin enforcement', () => {
    it('allows requests without an Origin header (non-browser clients)', async () => {
      const { app } = await createConfiguredTestApp({
        NODE_ENV: 'production',
        WEB_ORIGIN: 'https://mycashflo.vercel.app',
      });

      try {
        const res = await request(app.getHttpServer()).get('/api/health');
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'ok' });
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
      } finally {
        await app.close();
      }
    });

    it('allows approved origins on GET, POST, and OPTIONS preflight with proper CORS headers', async () => {
      const { app } = await createConfiguredTestApp({
        NODE_ENV: 'production',
        WEB_ORIGIN: 'https://mycashflo.vercel.app',
      });

      try {
        const getRes = await request(app.getHttpServer())
          .get('/api/health')
          .set('Origin', 'https://mycashflo.vercel.app');
        expect(getRes.status).toBe(200);
        expect(getRes.headers['access-control-allow-origin']).toBe('https://mycashflo.vercel.app');
        expect(getRes.headers['access-control-allow-credentials']).toBe('true');

        const preflightRes = await request(app.getHttpServer())
          .options('/api/health/echo')
          .set('Origin', 'https://mycashflo.vercel.app')
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'Content-Type, Authorization');
        expect(preflightRes.status).toBe(204);
        expect(preflightRes.headers['access-control-allow-origin']).toBe(
          'https://mycashflo.vercel.app',
        );
        expect(preflightRes.headers['access-control-allow-credentials']).toBe('true');
        expect(preflightRes.headers['access-control-allow-methods']).toContain('POST');

        const postRes = await request(app.getHttpServer())
          .post('/api/health/echo')
          .set('Origin', 'https://mycashflo.vercel.app')
          .send({ ok: true });
        expect(postRes.status).toBe(201);
        expect(postRes.headers['access-control-allow-origin']).toBe('https://mycashflo.vercel.app');
      } finally {
        await app.close();
      }
    });

    it('rejects disallowed origins with 403 (never 500) and omits permissive CORS headers across GET, POST, and OPTIONS preflight', async () => {
      const { app } = await createConfiguredTestApp({
        NODE_ENV: 'production',
        WEB_ORIGIN: 'https://mycashflo.vercel.app',
      });

      const disallowedOrigins = [
        'https://evil.example',
        'http://localhost:5173',
        'null',
        '',
      ];

      try {
        for (const badOrigin of disallowedOrigins) {
          const getRes = await request(app.getHttpServer())
            .get('/api/health')
            .set('Origin', badOrigin);
          expect(getRes.status).toBe(403);
          expect(getRes.status).not.toBe(500);
          expect(getRes.headers['access-control-allow-origin']).toBeUndefined();
          expect(getRes.headers['access-control-allow-credentials']).toBeUndefined();
          expect(getRes.headers['x-content-type-options']).toBe('nosniff');

          const postRes = await request(app.getHttpServer())
            .post('/api/health/echo')
            .set('Origin', badOrigin)
            .send({ ok: true });
          expect(postRes.status).toBe(403);
          expect(postRes.status).not.toBe(500);
          expect(postRes.headers['access-control-allow-origin']).toBeUndefined();

          const preflightRes = await request(app.getHttpServer())
            .options('/api/health/echo')
            .set('Origin', badOrigin)
            .set('Access-Control-Request-Method', 'POST');
          expect(preflightRes.status).toBe(403);
          expect(preflightRes.status).not.toBe(500);
          expect(preflightRes.headers['access-control-allow-origin']).toBeUndefined();
          expect(preflightRes.headers['access-control-allow-credentials']).toBeUndefined();
          expect(preflightRes.headers['access-control-allow-methods']).toBeUndefined();
        }
      } finally {
        await app.close();
      }
    });
  });
});
