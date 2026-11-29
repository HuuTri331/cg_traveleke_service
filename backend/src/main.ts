// 1. KHỞI TẠO OPENTELEMETRY SDK ĐẦU TIÊN (Trước khi NestJS & các thư viện mạng được load)
import './observability/otel';

import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as path from 'path';

import { AppModule } from './app.module';
import {
  ObservabilityLoggerService,
  logWithTrace,
} from './observability/observability.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Sử dụng Winston + OpenTelemetry Structured Logger thay thế console mặc định
  const observabilityLogger = app.get(ObservabilityLoggerService);
  app.useLogger(observabilityLogger);

  const configService = app.get(ConfigService);
  if (process.env.TRUST_PROXY === 'true') {
    app.set('trust proxy', 1);
  }
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '1mb' });
  app.disable('x-powered-by');
  app.use((req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    if (typeof req?.url === 'string' && req.url.startsWith('/uploads/')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      );
    } else {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      );
    }
    next();
  });

  // Cung cấp thư mục tĩnh /uploads để xem và tải ảnh
  app.useStaticAssets(path.join(process.cwd(), 'uploads'), {
    prefix: '/uploads/',
  });

  // Tất cả API đều bắt đầu bằng /api
  app.setGlobalPrefix('api');

  // Cho phép frontend Next.js gọi sang backend kèm HttpOnly Cookie và các Custom Security Headers
  const rawFrontendUrl =
    configService.get<string>('FRONTEND_URL') ?? 'http://localhost:3000';
  const allowedCorsOrigins = rawFrontendUrl
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (process.env.NODE_ENV !== 'production') {
    if (!allowedCorsOrigins.includes('http://localhost:3000')) {
      allowedCorsOrigins.push('http://localhost:3000');
    }
    if (!allowedCorsOrigins.includes('http://127.0.0.1:3000')) {
      allowedCorsOrigins.push('http://127.0.0.1:3000');
    }
  }
  app.enableCors({
    origin: allowedCorsOrigins,
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Auth-Context',
      'X-Requested-With',
      'Idempotency-Key',
      'Accept',
    ],
  });

  // Validate dữ liệu request toàn hệ thống
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const port = configService.get<number>('PORT') ?? 3001;

  await app.listen(port);

  logWithTrace(
    'info',
    `Traveleke API running at http://localhost:${port}/api`,
    {
      port,
      prefix: '/api',
    },
  );

  console.log(`\n======================================================`);
  console.log(`🚀 [Traveleke Backend] API is ready and listening!`);
  console.log(`📍 Endpoint: http://localhost:${port}/api`);
  console.log(`🏥 Health:   http://localhost:${port}/api/health`);
  console.log(`======================================================\n`);
}

void bootstrap();
