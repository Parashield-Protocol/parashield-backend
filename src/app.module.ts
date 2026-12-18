import { Logger, MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { UserThrottlerGuard } from './common/guards/user-throttler.guard';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { PolicyModule } from './policy/policy.module';
import { OracleModule } from './oracle/oracle.module';
import { ClaimsModule } from './claims/claims.module';
import { StellarModule } from './stellar/stellar.module';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { HealthModule } from './health/health.module';
import { RedisModule } from './redis/redis.module';
import { ThrottlerStorageService } from './redis/throttler-storage.service';
import { VersioningInterceptor } from './common/interceptors/versioning.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { BigIntSerializerInterceptor } from './common/interceptors/bigint-serializer.interceptor';
import { WebhooksModule } from './common/webhooks/webhooks.module';
import { validateJwtSecret } from './auth/jwt-secret.validator';
import { validateAllSecrets } from './common/secrets/secret-validator';
import { OpenTelemetryShutdownHook } from './common/telemetry/opentelemetry';
import { validatePortEnv } from './common/utils/config.utils';
import { IdempotencyMiddleware } from './common/middleware/idempotency.middleware';
import { InputSanitizationMiddleware } from './common/middleware/input-sanitization.middleware';
import {
  RequestTimeoutMiddleware,
  REQUEST_TIMEOUT_MS,
  SERVER_TIMEOUT_MS,
} from './common/middleware/request-timeout.middleware';
import { UsdcPrecisionValidationMiddleware } from './common/middleware/usdc-precision-validation.middleware';
import { RequestContextMiddleware } from './common/middleware/request-context.middleware';

/**
 * Validate loaded environment configuration at startup without mutating input.
 * Throws on missing or invalid required values and returns a validated config object.
 */
function validateConfig(config: Record<string, unknown>): Record<string, unknown> {
  const errors: string[] = [];
  const configLogger = new Logger('ConfigValidation');
  let validatedPort = config['PORT'];

  try {
    validatedPort = validatePortEnv(config['PORT']);
  } catch (err) {
    errors.push((err as Error).message);
  }

  // #343 — not a hard requirement (a localhost fallback is fine for local
  // dev), but the ThrottlerModule storage below falls back to it silently,
  // which is easy to miss in a real deployment that meant to point at a
  // shared Redis instance.
  if (!config['REDIS_URL']) {
    configLogger.warn('REDIS_URL is not set — falling back to redis://localhost:6379');
  }

  // #710 — Validate Redis startup-retry tuning. All optional; defaults live in
  // src/redis/redis-startup.ts and are documented in .env.example / README.
  const redisRetryBounds: Array<{ key: string; min: number; max: number }> = [
    { key: 'REDIS_STARTUP_MAX_ATTEMPTS', min: 1, max: 100 },
    { key: 'REDIS_STARTUP_INITIAL_DELAY_MS', min: 0, max: 60000 },
    { key: 'REDIS_STARTUP_MAX_DELAY_MS', min: 0, max: 300000 },
    { key: 'REDIS_STARTUP_ATTEMPT_TIMEOUT_MS', min: 1, max: 120000 },
  ];
  for (const { key, min, max } of redisRetryBounds) {
    const raw = config[key] as string | undefined;
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        errors.push(`${key} must be an integer between ${min} and ${max}`);
      }
    }
  }

  // #716 — Validate all secrets for length, format, entropy, and placeholders
  const nodeEnv = (config['NODE_ENV'] as string) || process.env.NODE_ENV || 'development';
  try {
    validateAllSecrets(config, nodeEnv);
  } catch (err) {
    errors.push((err as Error).message);
  }

  const jwtSecretValidation = validateJwtSecret(config['JWT_SECRET'] as string | undefined, nodeEnv);
  if (!jwtSecretValidation.valid) {
    errors.push(jwtSecretValidation.error!);
  }

  // #681 — Validate AUTH_NONCE_TTL_SECONDS if configured
  const nonceTtl = config['AUTH_NONCE_TTL_SECONDS'] as string | undefined;
  if (nonceTtl !== undefined && nonceTtl !== '') {
    const parsed = Number(nonceTtl);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 86400) {
      errors.push('AUTH_NONCE_TTL_SECONDS must be a positive integer between 1 and 86400');
    }
  }

  if (!config['DATABASE_URL']) {
    errors.push('DATABASE_URL is required');
  } else {
    // #669 — Validate DATABASE_URL format
    const dbUrl = config['DATABASE_URL'] as string;
    if (!dbUrl.startsWith('postgresql://') && !dbUrl.startsWith('postgres://')) {
      errors.push('DATABASE_URL must be a valid PostgreSQL connection string (postgresql:// or postgres://)');
    }
  }

  // #676 — Validate Prisma connection pool tuning environment variables
  const connLimit = config['DATABASE_CONNECTION_LIMIT'] as string | undefined;
  if (connLimit !== undefined && connLimit !== '') {
    const parsed = Number(connLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      errors.push('DATABASE_CONNECTION_LIMIT must be a positive integer between 1 and 500');
    }
  }

  const poolTimeout = config['DATABASE_POOL_TIMEOUT'] as string | undefined;
  if (poolTimeout !== undefined && poolTimeout !== '') {
    const parsed = Number(poolTimeout);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 300) {
      errors.push('DATABASE_POOL_TIMEOUT must be a positive integer between 1 and 300');
    }
  }

  const connectTimeout = config['DATABASE_CONNECT_TIMEOUT'] as string | undefined;
  if (connectTimeout !== undefined && connectTimeout !== '') {
    const parsed = Number(connectTimeout);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 120) {
      errors.push('DATABASE_CONNECT_TIMEOUT must be a positive integer between 1 and 120');
    }
  }

  // #686 — Validate oracle batching environment variables
  const oracleBatchSize = config['ORACLE_BATCH_SIZE'] as string | undefined;
  if (oracleBatchSize !== undefined && oracleBatchSize !== '') {
    const parsed = Number(oracleBatchSize);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
      errors.push('ORACLE_BATCH_SIZE must be a positive integer between 1 and 1000');
    }
  }

  const oracleFlushInterval = config['ORACLE_FLUSH_INTERVAL_MS'] as string | undefined;
  if (oracleFlushInterval !== undefined && oracleFlushInterval !== '') {
    const parsed = Number(oracleFlushInterval);
    if (!Number.isInteger(parsed) || parsed < 10 || parsed > 60000) {
      errors.push('ORACLE_FLUSH_INTERVAL_MS must be an integer between 10 and 60000');
    }
  }

  const oracleMaxBuffer = config['ORACLE_BUFFER_MAX_SIZE'] as string | undefined;
  if (oracleMaxBuffer !== undefined && oracleMaxBuffer !== '') {
    const parsed = Number(oracleMaxBuffer);
    if (!Number.isInteger(parsed) || parsed < 10 || parsed > 10000) {
      errors.push('ORACLE_BUFFER_MAX_SIZE must be an integer between 10 and 10000');
    }
  }

  if (!config['STELLAR_RPC_URL']) {
    errors.push('STELLAR_RPC_URL is required');
  }

  if (!config['KEEPER_SECRET_KEY']) {
    errors.push('KEEPER_SECRET_KEY is required');
  }

  // #669 — Validate API keys are present
  const operatorApiKey = config['ORACLE_OPERATOR_API_KEY'] as string | undefined;
  const adminApiKey = config['ADMIN_API_KEY'] as string | undefined;
  if (!operatorApiKey && !adminApiKey) {
    errors.push('At least one of ORACLE_OPERATOR_API_KEY or ADMIN_API_KEY is required');
  }

  const claimsContract = config['CLAIMS_PROCESSOR_CONTRACT'] as string | undefined;
  if (claimsContract && !/^C[A-Z2-7]{55}$/.test(claimsContract)) {
    errors.push(
      'CLAIMS_PROCESSOR_CONTRACT must be a valid Stellar contract ID (C...)',
    );
  }

  const policyContract = config['POLICY_ENGINE_CONTRACT'] as string | undefined;
  if (policyContract && !/^C[A-Z2-7]{55}$/.test(policyContract)) {
    errors.push(
      'POLICY_ENGINE_CONTRACT must be a valid Stellar contract ID (C...)',
    );
  }

  // #669 — Validate CORS_ORIGIN is set and has no wildcards
  const corsOrigin = config['CORS_ORIGIN'] as string | undefined;
  if (!corsOrigin) {
    errors.push('CORS_ORIGIN is required');
  } else {
    const origins = corsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
    if (origins.some((o) => o === '*' || o === 'null' || o.includes('*'))) {
      errors.push('CORS_ORIGIN must not contain wildcards (*)');
    }
  }

  if (errors.length > 0) {
    throw new Error(`Configuration validation failed:\n${errors.join('\n')}`);
  }

  return {
    ...config,
    PORT: validatedPort,
  };
}

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateConfig }),
    ScheduleModule.forRoot(),
    RedisModule,
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [ThrottlerStorageService],
      useFactory: (storage: ThrottlerStorageService) => ({
        throttlers: [
          {
            ttl: 60000,
            limit: 60,
          },
        ],
        storage,
      }),
    }),
    PrismaModule,
    StellarModule,
    AuthModule,
    PolicyModule,
    OracleModule,
    ClaimsModule,
    HealthModule,
    WebhooksModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: UserThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: BigIntSerializerInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: VersioningInterceptor,
    },
    OpenTelemetryShutdownHook,
    { provide: REQUEST_TIMEOUT_MS, useValue: SERVER_TIMEOUT_MS },
    RequestTimeoutMiddleware,
    InputSanitizationMiddleware,
    UsdcPrecisionValidationMiddleware,
    RequestContextMiddleware,
    IdempotencyMiddleware,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(
        RequestTimeoutMiddleware,
        RequestContextMiddleware,
        InputSanitizationMiddleware,
        UsdcPrecisionValidationMiddleware,
        IdempotencyMiddleware,
      )
      .forRoutes({ path: '{*path}', method: RequestMethod.ALL });
  }
}
