import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as express from 'express';

export interface ConfigureAppResult {
  isProduction: boolean;
  swaggerEnabled: boolean;
  allowedOrigins: string[];
}

export function parseAllowedOrigins(rawWebOrigin?: string | null): string[] {
  const effective = rawWebOrigin ?? 'http://localhost:5173';
  return effective
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function isCorsOriginAllowed(
  origin: string | undefined,
  allowedOrigins: readonly string[],
  isProduction: boolean,
): boolean {
  if (origin === undefined) {
    return true;
  }

  const trimmed = origin.trim();
  if (!trimmed) {
    return false;
  }

  if (allowedOrigins.includes(trimmed)) {
    return true;
  }

  if (!isProduction) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' && parsed.hostname.toLowerCase() === 'localhost') {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

export function configureApp(
  app: INestApplication,
  config?: Pick<ConfigService, 'get'>,
): ConfigureAppResult {
  const resolvedConfig = config ?? app.get(ConfigService);
  const rawNodeEnv =
    resolvedConfig?.get<string>('NODE_ENV') ?? process.env.NODE_ENV ?? 'development';
  const isProduction = rawNodeEnv.trim().toLowerCase() === 'production';

  // Global prefix
  app.setGlobalPrefix('api');

  // Security Headers Middleware (SEC-CSRF-001: defense-in-depth against MIME sniffing, clickjacking & framing)
  app.use((_req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('X-XSS-Protection', '0');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
    next();
  });

  // Global JSON and URL-encoded limit restricted to 1MB to prevent DoS memory exhaustion (SEC-INPUT-001)
  // Preserve raw request body buffer for cryptographic webhook signature verification (e.g. Stripe, Razorpay)
  app.use(
    express.json({
      limit: '1mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(
    express.urlencoded({
      extended: true,
      limit: '1mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );

  // CORS — validate allowed origins and protect against cross-site exploitation (SEC-CSRF-001)
  const rawWebOrigin =
    resolvedConfig?.get<string>('WEB_ORIGIN') ?? process.env.WEB_ORIGIN ?? 'http://localhost:5173';
  const allowedOrigins = parseAllowedOrigins(rawWebOrigin);

  // Explicitly reject disallowed browser Origin headers with 403 and no permissive CORS headers
  // instead of throwing into Express error middleware (HTTP 500) or letting unhandled preflights 404.
  app.use((req: any, res: any, next: any) => {
    const rawOriginHeader = req.headers?.origin;
    if (rawOriginHeader !== undefined) {
      res.setHeader('Vary', 'Origin');
      const originValue = Array.isArray(rawOriginHeader) ? rawOriginHeader[0] : rawOriginHeader;
      if (
        typeof originValue !== 'string' ||
        !isCorsOriginAllowed(originValue, allowedOrigins, isProduction)
      ) {
        res.status(403).json({
          statusCode: 403,
          error: 'Forbidden',
          message: 'Origin not allowed',
        });
        return;
      }
    }
    next();
  });

  app.enableCors({
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      callback(null, isCorsOriginAllowed(origin, allowedOrigins, isProduction));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
    exposedHeaders: [
      'Content-Disposition',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'Retry-After',
    ],
    credentials: true,
  });

  // Global validation pipe (class-validator DTOs)
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown properties
      forbidNonWhitelisted: true,
      transform: true, // auto-transform query params to their declared types
    }),
  );

  // Swagger / OpenAPI — disabled in production so API schemas are not publicly exposed
  const swaggerEnabled = !isProduction;
  if (swaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('myCashflo API')
      .setDescription('AI-powered collections and receivables management REST API')
      .setVersion('0.1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
  }

  return {
    isProduction,
    swaggerEnabled,
    allowedOrigins,
  };
}
