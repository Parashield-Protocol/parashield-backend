import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Sse,
  MessageEvent,
  Param,
  Query,
  Body,
  HttpCode,
  HttpStatus,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  UseGuards,
  UseInterceptors,
  Req,
  Res,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { StreamingInterceptor } from '../common/interceptors/streaming.interceptor';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
  ApiParam,
  ApiExtraModels,
  getSchemaPath,
} from '@nestjs/swagger';
import { ApiErrorResponse } from '../common/swagger/api-error-responses';
import { PolicyService } from './policy.service';
import { BuyPolicyDto } from './dto/buy-policy.dto';
import { ConfirmPolicyDto } from './dto/confirm-policy.dto';
import { CreateProductDto, UpdateProductDto } from './dto/admin-product.dto';
import { UpdatePolicyDto } from './dto/update-policy.dto';
import { ProductResponseDto, PolicyResponseDto, CancellationResponseDto } from './dto/policy-response.dto';
import { ResponseDto, PaginatedResponseDto } from '../common/dto/response.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OperatorAuthGuard } from '../auth/operator-auth.guard';
import { AdminRoleGuard } from '../auth/admin-role.guard';
import { AuthenticatedRequest } from '../auth/authenticated-request';
import { StatusEventsService } from '../common/events/status-events.service';
import { PolicyStatusEventDto } from '../common/events/dto/sse-event.dto';
import { CacheControlInterceptor } from '../common/interceptors/cache-control.interceptor';

// #491 — how often the policy SSE stream writes a heartbeat. Writing to a
// socket whose peer vanished without a FIN (crashed client, dropped network)
// is what eventually surfaces the dead connection as an error/'close', so the
// subscription gets torn down instead of lingering until the policy changes.
export const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
// OS-level TCP keepalive probes back up the heartbeat for idle sockets.
const SSE_TCP_KEEPALIVE_MS = 30_000;

/**
 * Quote a CSV cell when needed (#853). Values containing a comma, double quote
 * or line break are wrapped in double quotes, with internal quotes doubled.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

@ApiTags('policy')
@Controller()
@UseInterceptors(CacheControlInterceptor)
@ApiExtraModels(ResponseDto, PaginatedResponseDto, ProductResponseDto, PolicyResponseDto, CancellationResponseDto)
@ApiExtraModels(ResponseDto, PaginatedResponseDto, ProductResponseDto, PolicyResponseDto, PolicyStatusEventDto)
export class PolicyController {
  private readonly logger = new Logger(PolicyController.name);

  constructor(
    private readonly policy: PolicyService,
    private readonly statusEvents: StatusEventsService,
  ) {}

  /** GET /api/v1/products — list all active insurance products with pagination */
  @Get('products')
  @UseInterceptors(StreamingInterceptor)
  @ApiOperation({ summary: 'List all active insurance products with pagination' })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (default 1)', example: 1 })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page, max 100 (default 20)', example: 20 })
  @ApiQuery({
    name: 'stream',
    required: false,
    description: "Set to 'true' to receive the data array as NDJSON (one item per line). Alternatively send Accept: application/x-ndjson. Pagination metadata available in X-Total-Count, X-Page, X-Limit headers.",
    example: 'true',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns paginated products — { success, data, total, page, limit }',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        {
          properties: {
            data: { type: 'array', items: { $ref: getSchemaPath(ProductResponseDto) } },
          },
        },
      ],
    },
  })
  async getProducts(
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '20',
  ) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const result = await this.policy.getActiveProducts(pageNum, limitNum);
    return { success: true, ...result };
  }

  /** GET /api/v1/policies/me?page=&limit= — get paginated policies for the authenticated wallet */
  @Get('policies/me')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(StreamingInterceptor)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get paginated policies for the authenticated wallet' })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (default 1)', example: 1 })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page, max 100 (default 20)', example: 20 })
  @ApiQuery({
    name: 'stream',
    required: false,
    description: "Set to 'true' to receive the data array as NDJSON (one item per line). Alternatively send Accept: application/x-ndjson. Pagination metadata available in X-Total-Count, X-Page, X-Limit headers.",
    example: 'true',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Optional full-text search query across policy fields',
    example: 'drought',
  })
  @ApiResponse({
    status: 200,
    description: 'Returns paginated policies — { success, data, total, page, limit }',
    schema: {
      allOf: [
        { $ref: getSchemaPath(PaginatedResponseDto) },
        {
          properties: {
            data: { type: 'array', items: { $ref: getSchemaPath(PolicyResponseDto) } },
          },
        },
      ],
    },
  })
  async getMyPolicies(
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '20',
    @Req() req: AuthenticatedRequest,
    @Query('q') q?: string,
  ) {
    // #345 — wallet used to come from a client-supplied query param, checked
    // only for authorization against the JWT wallet; the JWT wallet was
    // always the one actually used, making the param redundant and confusing.
    const authedWallet = req?.user?.walletAddress || req?.wallet;
    if (!authedWallet) {
      throw new BadRequestException(
        'Not authenticated. Please log in with a valid JWT token or Stellar wallet signature.',
      );
    }
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));

    // #731 — if search query is provided, use PostgreSQL full-text search
    if (q && q.trim()) {
      const result = await this.policy.searchPolicies(q.trim(), authedWallet, pageNum, limitNum);
      return { success: true, ...result };
    }

    const result = await this.policy.getUserPolicies(authedWallet, pageNum, limitNum);
    return { success: true, ...result };
  }

  /** GET /api/v1/policies/search?q=... — search policies using PostgreSQL full-text search (#731) */
  @Get('policies/search')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(StreamingInterceptor)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Search policies using PostgreSQL full-text search' })
  @ApiQuery({ name: 'q', required: true, description: 'Search term for full-text search' })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (default 1)', example: 1 })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page, max 100 (default 20)', example: 20 })
  @ApiResponse({
    status: 200,
    description: 'Returns paginated search results ranked by relevance',
    schema: {
      allOf: [
        { $ref: getSchemaPath(PaginatedResponseDto) },
        {
          properties: {
            data: { type: 'array', items: { $ref: getSchemaPath(PolicyResponseDto) } },
          },
        },
      ],
    },
  })
  async searchPolicies(
    @Query('q') q: string,
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '20',
    @Req() req: AuthenticatedRequest,
  ) {
    const authedWallet = req.user?.walletAddress || req.wallet;
    if (!authedWallet) {
      throw new BadRequestException(
        'Not authenticated. Please log in with a valid JWT token or Stellar wallet signature.',
      );
    }
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const result = await this.policy.searchPolicies(q, authedWallet, pageNum, limitNum);
    return { success: true, ...result };
  }

  /** GET /api/v1/policies/:id — get a single policy by ID (owner only) (#729) */
  @Get('policies/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get a single policy by ID' })
  @ApiParam({ name: 'id', description: 'Policy UUID' })
  @ApiResponse({
    status: 200,
    description: 'Returns the policy details',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        { properties: { data: { $ref: getSchemaPath(PolicyResponseDto) } } },
      ],
    },
  })
  @ApiErrorResponse(403, 'Policy belongs to a different wallet.', undefined, 'Policy belongs to a different wallet')
  @ApiErrorResponse(404, 'No policy found for the given ID.', undefined, 'Policy not found')
  async getPolicy(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const policyData = await this.policy.getPolicy(id);
    if (!policyData) {
      throw new NotFoundException(`Policy ${id} not found`);
    }
    const authedWallet = req.user?.walletAddress || req.wallet;
    // #729 — Check ownership before returning sensitive details (premium rate, coverage, etc.)
    // and log unauthorized access attempts.
    if (policyData.policyholder !== authedWallet) {
      this.logger.warn(
        `Unauthorized access attempt: policy ${id} (owned by ${policyData.policyholder}) requested by wallet ${authedWallet ?? 'anonymous'}`,
      );
      throw new ForbiddenException('Policy belongs to a different wallet');
    }
    return { success: true, data: policyData };
  }

  /** POST /api/v1/policies/buy — calculate premium and return quote */
  @Post('policies/buy')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get premium quote for requested coverage' })
  @ApiResponse({
    status: 200,
    description: 'Returns premium quote for the requested coverage',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        {
          properties: {
            data: {
              type: 'object',
              properties: {
                quote: {
                  type: 'object',
                  properties: {
                    productId:   { type: 'string' },
                    productName: { type: 'string' },
                    coverageXlm: { type: 'number' },
                    premiumXlm:  { type: 'number' },
                    duration:    { type: 'number' },
                    wallet:      { type: 'string' },
                  },
                },
              },
            },
          },
        },
      ],
    },
  })
  @ApiErrorResponse(400, 'Invalid request body, pool capacity exceeded, or malformed oracleKey.', undefined, 'Pool capacity exceeded for this product')
  async buyPolicy(@Req() req: AuthenticatedRequest, @Body() dto: BuyPolicyDto) {
    const authedWallet = req.user?.walletAddress || req.wallet;
    if (dto.walletAddress !== authedWallet) {
      throw new ForbiddenException(
        `Wallet address in request (${dto.walletAddress}) does not match the authenticated wallet (${authedWallet}). Ensure you are signed in with the correct Stellar wallet.`,
      );
    }
    // #487 — look up the one product we need instead of loading the whole
    // (paginated) active catalogue on every quote. getProductById only
    // returns ACTIVE products, so inactive/unknown IDs still 404 below.
    const product = await this.policy.getProductById(dto.productId);

    if (!product) {
      throw new NotFoundException(`Product ${dto.productId} not found`);
    }

    // #131: validate pool capacity; #132: validate oracleKey format at quote time
    const validation = await this.policy.validateCoverage(dto.coverageXlm, product, dto.oracleKey);
    if (!validation.valid) {
      throw new BadRequestException(validation.reason);
    }

    await this.policy.validatePoolCapacity(dto.coverageXlm);

    const premiumXlm = this.policy.calculatePremium(
      dto.coverageXlm,
      product.premiumRate,
      dto.duration,
    );

    return {
      success: true,
      data: {
        quote: {
          productId:   dto.productId,
          productName: product.name,
          coverageXlm: dto.coverageXlm,
          premiumXlm,
          duration:    dto.duration,
          wallet:      dto.walletAddress,
        },
      },
    };
  }

  /** POST /api/v1/policies/confirm — submit signed XDR to complete policy purchase */
  @Post('policies/confirm')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit signed XDR to complete policy purchase on-chain' })
  @ApiResponse({
    status: 200,
    description: 'Policy created on-chain and persisted; returns policyId and txHash',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        {
          properties: {
            data: {
              type: 'object',
              properties: {
                policyId: { type: 'string' },
                txHash:   { type: 'string' },
              },
            },
          },
        },
      ],
    },
  })
  @ApiErrorResponse(400, 'Invalid request body or on-chain XDR submission failed.', undefined, 'On-chain submission failed')
  @ApiErrorResponse(409, 'A policy already exists for this wallet, product, and oracle key combination.', undefined, 'Policy already exists for this wallet and product')
  @ApiErrorResponse(410, 'The signed XDR has expired — request a new one.', undefined, 'Signed XDR has expired')
  async confirmPolicy(@Body() dto: ConfirmPolicyDto, @Req() req: AuthenticatedRequest) {
    const authedWallet = req.user?.walletAddress || req.wallet;
    if (!authedWallet) {
      throw new UnauthorizedException(
        'Not authenticated. Please log in with a valid JWT token or Stellar wallet signature.',
      );
    }
    if (dto.walletAddress !== authedWallet) {
      throw new ForbiddenException(
        `Wallet address in request (${dto.walletAddress}) does not match the authenticated wallet (${authedWallet}). Ensure you are signed in with the correct Stellar wallet.`,
      );
    }
    const result = await this.policy.confirmAndCreatePolicy(dto, authedWallet);
    return { success: true, data: result };
  }

  /** POST /api/v1/policies/:id/cancel — policyholder voluntarily cancels an ACTIVE policy */
  @Post('policies/:id/cancel')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancel an active policy' })
  @ApiParam({ name: 'id', description: 'Policy UUID' })
  @ApiResponse({
    status: 200,
    description: 'Policy cancelled',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        { properties: { data: { $ref: getSchemaPath(CancellationResponseDto) } } },
      ],
    },
  })
  @ApiErrorResponse(403, 'Policy belongs to a different wallet.', undefined, 'Policy belongs to a different wallet')
  @ApiErrorResponse(404, 'No policy found for the given ID.', undefined, 'Policy not found')
  @ApiErrorResponse(409, 'Policy is not in ACTIVE status and cannot be cancelled.', undefined, 'Policy is no longer ACTIVE and cannot be cancelled')
  async cancelPolicy(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const policyData = await this.policy.getPolicy(id);
    if (!policyData) {
      throw new NotFoundException(`Policy ${id} not found`);
    }
    const authedWallet = req.user?.walletAddress || req.wallet;
    if (policyData.policyholder !== authedWallet) {
      throw new ForbiddenException('Policy belongs to a different wallet');
    }
    const result = await this.policy.cancelPolicy(id, authedWallet);
    return { success: true, data: result };
  }

  /** PATCH /api/v1/policies/:id — update a policy (e.g. change oracleKey) (#717) */
  @Patch('policies/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update a policy (e.g. change oracleKey)' })
  @ApiParam({ name: 'id', description: 'Policy UUID' })
  @ApiResponse({
    status: 200,
    description: 'Returns the updated policy',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        { properties: { data: { $ref: getSchemaPath(PolicyResponseDto) } } },
      ],
    },
  })
  @ApiErrorResponse(400, 'Invalid oracleKey format or period, or endTime is not after startTime.', undefined, 'Invalid policy update')
  @ApiErrorResponse(401, 'Missing or invalid JWT.', undefined, 'Missing or invalid token')
  @ApiErrorResponse(403, 'Policy belongs to a different wallet.', undefined, 'Policy belongs to a different wallet')
  @ApiErrorResponse(404, 'No policy found for the given ID.', undefined, 'Policy not found')
  async updatePolicy(
    @Param('id') id: string,
    @Body() dto: UpdatePolicyDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const authedWallet = req.user?.walletAddress || req.wallet;
    if (!authedWallet) {
      throw new UnauthorizedException('Not authenticated');
    }
    const policyData = await this.policy.getPolicy(id);
    if (!policyData) {
      throw new NotFoundException(`Policy ${id} not found`);
    }
    if (policyData.policyholder !== authedWallet) {
      throw new ForbiddenException('Policy belongs to a different wallet');
    }
    const correlationId = (req.headers?.['x-correlation-id'] || req.headers?.['x-request-id']) as string | undefined;
    const result = await this.policy.updatePolicy(id, dto, authedWallet, correlationId);
    return { success: true, data: result };
  }

  // #347 — admin-only product management. OperatorAuthGuard authenticates
  // (admin API key or admin JWT); AdminRoleGuard then authorizes, so a
  // non-admin JWT or the oracle-only operator key cannot manage products.

  /** POST /api/v1/admin/products — create a new insurance product */
  @Post('admin/products')
  @UseGuards(OperatorAuthGuard, AdminRoleGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[Admin] Create a new insurance product' })
  @ApiResponse({
    status: 201,
    description: 'Product created',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        { properties: { data: { $ref: getSchemaPath(ProductResponseDto) } } },
      ],
    },
  })
  @ApiErrorResponse(401, 'Missing or invalid operator API key or admin bearer token.', undefined, 'Missing or invalid operator API key')
  @ApiErrorResponse(403, 'Admin credentials required (admin JWT or ADMIN_API_KEY).', undefined, 'Admin credentials required')
  @HttpCode(HttpStatus.CREATED)
  async createProduct(@Body() dto: CreateProductDto) {
    const product = await this.policy.createProduct(dto);
    return { success: true, data: product };
  }

  /** PATCH /api/v1/admin/products/:id — update an insurance product */
  @Patch('admin/products/:id')
  @UseGuards(OperatorAuthGuard, AdminRoleGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[Admin] Update an insurance product' })
  @ApiParam({ name: 'id', description: 'Product UUID' })
  @ApiResponse({
    status: 200,
    description: 'Product updated',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        { properties: { data: { $ref: getSchemaPath(ProductResponseDto) } } },
      ],
    },
  })
  @ApiErrorResponse(401, 'Missing or invalid operator API key or admin bearer token.', undefined, 'Missing or invalid operator API key')
  @ApiErrorResponse(403, 'Admin credentials required (admin JWT or ADMIN_API_KEY).', undefined, 'Admin credentials required')
  @ApiErrorResponse(404, 'No product found for the given ID.', undefined, 'Product not found')
  async updateProduct(@Param('id') id: string, @Body() dto: UpdateProductDto) {
    const product = await this.policy.updateProduct(id, dto);
    return { success: true, data: product };
  }

  /** DELETE /api/v1/admin/products/:id — deactivate an insurance product */
  @Delete('admin/products/:id')
  @UseGuards(OperatorAuthGuard, AdminRoleGuard)
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: '[Admin] Deactivate an insurance product (soft delete)' })
  @ApiParam({ name: 'id', description: 'Product UUID' })
  @ApiResponse({
    status: 200,
    description: 'Product deactivated',
    schema: {
      allOf: [
        { $ref: getSchemaPath(ResponseDto) },
        { properties: { data: { $ref: getSchemaPath(ProductResponseDto) } } },
      ],
    },
  })
  @ApiErrorResponse(401, 'Missing or invalid operator API key or admin bearer token.', undefined, 'Missing or invalid operator API key')
  @ApiErrorResponse(403, 'Admin credentials required (admin JWT or ADMIN_API_KEY).', undefined, 'Admin credentials required')
  @ApiErrorResponse(404, 'No product found for the given ID.', undefined, 'Product not found')
  async deactivateProduct(@Param('id') id: string) {
    const product = await this.policy.deactivateProduct(id);
    return { success: true, data: product };
  }

  /**
   * GET /api/v1/policies/:id/events — Server-Sent Events stream of status
   * changes for a policy (#349), so the frontend doesn't have to poll.
   * Ownership-checked the same way as GET /policies/:id.
   */
  @Sse('policies/:id/events')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(StreamingInterceptor)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Server-Sent Events stream of status changes for a policy',
    description:
      'Opens an SSE connection that streams policy status transitions in real time. ' +
      'The current status is emitted immediately on connection, followed by events whenever the status changes. ' +
      'Possible status values: ACTIVE, PROCESSING, CLAIMED, CANCELLED, EXPIRED.\n\n' +
      'Event data schema:\n' +
      '```json\n' +
      '{ "policyId": "uuid", "status": "ACTIVE", "timestamp": 1700000000000 }\n' +
      '```\n\n' +
      'Connect with `EventSource`:\n' +
      '```js\n' +
      'const es = new EventSource("/api/v1/policies/:id/events", { withCredentials: true });\n' +
      "es.onmessage = (e) => console.log(JSON.parse(e.data));\n" +
      '```\n\n' +
      'Every 15 seconds the server also sends a named `heartbeat` event (`{ "timestamp": 1700000000000 }`) ' +
      'so dead connections are detected and cleaned up. `onmessage` ignores named events; listen with ' +
      '`es.addEventListener("heartbeat", ...)` if you want to use it for client-side liveness checks.',
  })
  @ApiParam({ name: 'id', description: 'Policy UUID' })
  @ApiResponse({
    status: 200,
    description: 'SSE stream of PolicyStatusEvent objects. Each message has a `data` field containing the event payload.',
    schema: { $ref: getSchemaPath(PolicyStatusEventDto) },
  })
  @ApiErrorResponse(403, 'Policy belongs to a different wallet.', undefined, 'Policy belongs to a different wallet')
  @ApiErrorResponse(404, 'No policy found for the given ID.', undefined, 'Policy not found')
  async policyStatusEvents(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<Observable<MessageEvent>> {
    const policyData = await this.policy.getPolicy(id);
    if (!policyData) {
      throw new NotFoundException(`Policy ${id} not found`);
    }
    const authedWallet = req.user?.walletAddress || req.wallet;
    if (policyData.policyholder !== authedWallet) {
      throw new ForbiddenException('Policy belongs to a different wallet');
    }

    return new Observable<MessageEvent>((subscriber) => {
      // Emit the current status immediately so a client doesn't have to wait
      // for the next transition just to know where things stand.
      subscriber.next({ data: { policyId: id, status: policyData.status, timestamp: Date.now() } });

      const unsubscribe = this.statusEvents.subscribeToPolicyStatus(id, (event) => {
        if (!subscriber.closed) {
          subscriber.next({ data: event });
        }
      }, authedWallet, () => {
        // #1065 — ownership check failed: surface an explicit error event
        // instead of silently dropping future updates, then close the stream.
        if (!subscriber.closed) {
          subscriber.next({ type: 'error', data: { message: 'Policy authorization revoked' } });
        }
        cleanup();
      });

      // #491 — detect clients that went away without a clean close. The
      // periodic write fails once the peer is gone, and both that and a
      // normal disconnect fire 'close' on the request, which completes the
      // stream and runs the teardown below.
      // #708 — re-validate policy authorization on heartbeat to reject revoked credentials.
      const heartbeat = setInterval(async () => {
        if (!subscriber.closed) {
          try {
            const currentPolicy = await this.policy.getPolicy(id);
            if (!currentPolicy || currentPolicy.policyholder !== authedWallet) {
              subscriber.error(new ForbiddenException('Policy authorization revoked'));
              cleanup();
              return;
            }
          } catch {
            /* ignore transient DB read errors during heartbeat */
          }
          subscriber.next({ type: 'heartbeat', data: { timestamp: Date.now() } });
        }
      }, SSE_HEARTBEAT_INTERVAL_MS);
      heartbeat.unref?.();

      req.socket?.setKeepAlive?.(true, SSE_TCP_KEEPALIVE_MS);

      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearInterval(heartbeat);
        req.off?.('close', onClose);
        unsubscribe();
        if (!subscriber.closed) {
          subscriber.complete();
        }
      };

      const onClose = () => cleanup();
      req.once?.('close', onClose);

      return () => cleanup();
    });
  }

  /**
   * GET /api/v1/policies/export/csv — Stream policies as CSV (#740).
   *
   * Uses a database cursor and writes rows incrementally to avoid building
   * the entire file in memory, preventing OOM on large exports.
   */
  @Get('policies/export/csv')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Export policies as CSV (streaming)',
    description:
      'Streams all policies as CSV rows using a database cursor, writing each row ' +
      'incrementally to avoid memory spikes on large exports.',
  })
  async exportCsv(@Req() req: AuthenticatedRequest, @Res() res: Response): Promise<void> {
    // #852 — export only the authenticated wallet's policies, never every policy in the system.
    const authedWallet = req?.user?.walletAddress || req?.wallet;
    if (!authedWallet) {
      throw new UnauthorizedException('Not authenticated. Please log in with a valid JWT token.');
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="policies-export.csv"');

    // Write CSV header
    res.write('id,status,premium,coverage,createdAt\n');

    // Use cursor-based pagination to stream rows without loading all into memory
    let cursor: string | undefined;
    const batchSize = 100;

    do {
      const batch = await this.policy.findAll({
        where: { policyholder: authedWallet },
        take: batchSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        orderBy: { id: 'asc' },
      });

      for (const policy of batch) {
        res.write(
          [policy.id, policy.status, policy.premium, policy.coverage, policy.createdAt]
            .map(csvCell)
            .join(',') + '\n',
        );
      }

      cursor = batch.length === batchSize ? batch[batch.length - 1].id : undefined;
    } while (cursor);

    res.end();
  }
}
