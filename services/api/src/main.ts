import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module.js';
import { configureApp } from './app.bootstrap.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: ['log', 'warn', 'error', 'debug'],
  });

  const config = app.get(ConfigService);
  const port = config.get<number>('PORT') ?? 3000;

  const { swaggerEnabled } = configureApp(app, config);

  // Graceful shutdown hooks for persistent Node.js service (SIGTERM / SIGINT)
  app.enableShutdownHooks();

  await app.listen(port, '0.0.0.0');
  Logger.log(`🚀 myCashflo API running on http://0.0.0.0:${port}/api`, 'Bootstrap');
  if (swaggerEnabled) {
    Logger.log(`📖 Swagger docs available at http://0.0.0.0:${port}/api/docs`, 'Bootstrap');
  }
}

await bootstrap();
