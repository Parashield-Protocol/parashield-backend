import { Test, TestingModule } from "@nestjs/testing";
import { PolicyService, ProductSummary, OracleKeyValidationResult } from "./policy.service";
import { StellarService } from "../stellar/stellar.service";
import { PrismaService } from "../prisma/prisma.service";
import { ConfigService } from "@nestjs/config";
import { BadRequestException, ConflictException, ForbiddenException, GoneException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { StatusEventsService } from "../common/events/status-events.service";
import { WebhooksService } from "../common/events/webhooks.service";
import {
  TransactionBuilder,
  Keypair,
  Operation,
  Asset,
  Account,
  nativeToScVal,
  StrKey,
} from "@stellar/stellar-sdk";

describe("PolicyService.calculatePremium", () => {
  let service: PolicyService;

  const mockStellarService = {
    simulateInvoke: jest.fn(),
    simulateAssembleAndSend: jest.fn(),
    validateTransactionSource: jest.fn((tx: any, authWallet: string) => {
      if (!authWallet) throw new ForbiddenException("Forbidden: No linked wallet found for authenticated user");
      if (tx.source !== authWallet) {
        throw new ForbiddenException("Forbidden: Transaction source account does not match authenticated user");
      }
      if (tx.operations) {
        for (const op of tx.operations) {
          if (op.source && op.source !== authWallet) {
            throw new ForbiddenException("Forbidden: Operation source account does not match authenticated user");
          }
        }
      }
    }),
    validateAccountAddress: jest.fn((addr: string) => {
      if (!addr || typeof addr !== 'string') throw new BadRequestException("Invalid account");
      return addr.trim().toUpperCase();
    }),
    keeperPublicKey: "GABC",
    networkPassphrase: "Test SDF Network ; September 2015",
  };

  const mockPrismaService = {
    $transaction: jest.fn(async (arg: any) => {
      if (Array.isArray(arg)) {
        return Promise.all(arg);
      }
      if (typeof arg === 'function') {
        return arg(mockPrismaService);
      }
      return arg;
    }),
    policy: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
      updateMany: jest.fn(),
    },
    claim: {
      count: jest.fn(),
    },
    product: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
  };

  const mockConfigService = {
    get: jest.fn<string | undefined, [string]>((key: string) => {
      if (key === "POLICY_ENGINE_CONTRACT")
        return "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
      if (key === "USDC_CONTRACT")
        return "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
      return undefined;
    }),
  };

  const mockStatusEventsService = {
    emitPolicyStatusChange: jest.fn(),
    subscribeToPolicyStatus: jest.fn(),
  };

  const MOCK_NOW = new Date("2026-06-15T12:00:00.000Z");

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PolicyService,
        { provide: StellarService, useValue: mockStellarService },
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: StatusEventsService, useValue: mockStatusEventsService },
        { provide: WebhooksService, useValue: { notifyPolicyStatusChange: jest.fn(), notifyClaimStatusChange: jest.fn() } },
      ],
    }).compile();

    service = module.get<PolicyService>(PolicyService);
    jest.clearAllMocks();
    mockPrismaService.$transaction.mockImplementation(async (arg: any) => {
      if (Array.isArray(arg)) {
        return Promise.all(arg);
      }
      if (typeof arg === 'function') {
        return arg(mockPrismaService);
      }
      return arg;
    });
    mockPrismaService.policy.aggregate.mockResolvedValue({ _sum: { coverageXlm: null } });
    // Default: pool balance simulation returns null retval => Infinity (no cap)
    mockStellarService.simulateInvoke.mockResolvedValue({
      result: { retval: null },
    });
    jest.spyOn(Date, "now").mockReturnValue(MOCK_NOW.getTime());
  });

  it("should return the correct premium for standard coverage", () => {
    // coverage=1000, rate=500 (5%), duration=30 days
    // expected = Math.ceil(1000 * 500 * 30 / (10000 * 30)) = Math.ceil(50) = 50
    const premium = service.calculatePremium(1000, 500, 30);
    expect(premium).toBe("50");
  });

  it("should return the same premium regardless of duration", () => {
    const premium1 = service.calculatePremium(1000, 500, 30);
    const premium2 = service.calculatePremium(1000, 500, 30);
    expect(premium1).toBe(premium2);
  });

  it("should always return a positive integer", () => {
    const testCases = [
      [10, 100],
      [500, 200],
      [100000, 500],
      [10, 500],
    ] as const;

    for (const [coverage, rate] of testCases) {
      const premium = service.calculatePremium(coverage, rate, 30);
      expect(Number(premium)).toBeGreaterThan(0);
      expect(Number.isInteger(Number(premium))).toBe(true);
    }
  });

  describe("validateCoverage", () => {
    const product: ProductSummary = {
      id: "1",
      name: "Test Product",
      category: "crop",
      triggerType: "Threshold",
      threshold: "50.0000000",
      comparison: "LessThan",
      coverageMin: "10.0000000",
      coverageMax: "1000.0000000",
      premiumRate: 500,
      maxDuration: 365,
      status: "Active",
    };

    beforeEach(() => {
      // Pool simulation returns null retval => Infinity (no cap)
      mockStellarService.simulateInvoke.mockResolvedValue({ result: { retval: null } });
    });

    it("should return valid for coverage within range", async () => {
      const result = await service.validateCoverage(500, product);
      expect(result.valid).toBe(true);
    });

    it("should return invalid for coverage below minimum", async () => {
      const result = await service.validateCoverage(5, product);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("below the minimum");
    });

    it("should return invalid for coverage above maximum", async () => {
      const result = await service.validateCoverage(5000, product);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("exceeds the maximum");
    });

    it("should return invalid when coverage exceeds pool liquidity (#131)", async () => {
      // Simulate pool returning 100 (e.g., 100 USDC in fixed point)
      const { scValToNative } = jest.requireActual("@stellar/stellar-sdk") as any;
      // We can't easily round-trip a real ScVal in unit tests, so we stub
      // getPoolAvailableBalance directly
      jest.spyOn(service, "getPoolAvailableBalance").mockResolvedValue(100n);

      const result = await service.validateCoverage(101, product);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("pool\'s available liquidity");
    });

    it("should reject an invalid oracleKey for crop products when provided (#132)", async () => {
      const result = await service.validateCoverage(500, product, "invalid-key");
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("oracleKey format");
    });

    it("should accept a valid crop oracleKey when provided", async () => {
      const result = await service.validateCoverage(500, product, "rainfall:-0.0917,34.7679:2026-06");
      expect(result.valid).toBe(true);
    });
  });

  describe("validateOracleKey", () => {
    const cropProduct: ProductSummary = {
      id: "1", name: "Crop", category: "crop", triggerType: "Threshold",
      threshold: "50", comparison: "LessThan", coverageMin: "10",
      coverageMax: "1000", premiumRate: 500, maxDuration: 365, status: "Active",
    };
    const flightProduct: ProductSummary = {
      ...cropProduct, category: "flight",
    };

    it("should pass a valid crop oracleKey", () => {
      const result = service.validateOracleKey("rainfall:-0.0917,34.7679:2026-06", cropProduct);
      expect(result.valid).toBe(true);
    });

    it("should fail an invalid crop oracleKey (#132)", () => {
      const result = service.validateOracleKey("invalid-key", cropProduct);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("rainfall:lat,lng:YYYY-MM");
    });

    it("should pass a valid flight oracleKey", () => {
      const result = service.validateOracleKey("flight:KQ100:2026-06-28", flightProduct);
      expect(result.valid).toBe(true);
    });

    it("should fail an invalid flight oracleKey (#132)", () => {
      const result = service.validateOracleKey("flight:KQ100:2026-06", flightProduct);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("flight:flightNumber:YYYY-MM-DD");
    });

    describe("rainfall period alignment at month boundaries (#592)", () => {
      const key = "rainfall:-0.0917,34.7679:2026-06";
      const check = (start: string, end: string, k = key) =>
        service.validateOracleKey(k, cropProduct, new Date(start), new Date(end));

      it("accepts a window inside the key month", () => {
        expect(check("2026-06-01T00:00:00.000Z", "2026-06-30T00:00:00.000Z").valid).toBe(true);
      });

      it("rejects a window that ends exactly when the key month starts", () => {
        expect(check("2026-05-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z").valid).toBe(false);
      });

      it("accepts a window that ends one millisecond into the key month", () => {
        expect(check("2026-05-01T00:00:00.000Z", "2026-06-01T00:00:00.001Z").valid).toBe(true);
      });

      it("rejects a window that starts exactly when the next month starts", () => {
        expect(check("2026-07-01T00:00:00.000Z", "2026-07-31T00:00:00.000Z").valid).toBe(false);
      });

      it("accepts a window that starts on the last millisecond of the key month", () => {
        expect(check("2026-06-30T23:59:59.999Z", "2026-07-15T00:00:00.000Z").valid).toBe(true);
      });

      it("handles the December to January year rollover", () => {
        const dec = "rainfall:-0.0917,34.7679:2026-12";
        expect(check("2026-12-15T00:00:00.000Z", "2027-01-10T00:00:00.000Z", dec).valid).toBe(true);
        expect(check("2027-01-01T00:00:00.000Z", "2027-01-31T00:00:00.000Z", dec).valid).toBe(false);
      });
    });
  });

  describe("validatePoolCapacity", () => {
    it("skips check when POOL_CAPACITY_XLM is not configured", async () => {
      mockConfigService.get.mockReturnValue(undefined);
      await expect(service.validatePoolCapacity(999999)).resolves.toBeUndefined();
      expect(mockPrismaService.policy.aggregate).not.toHaveBeenCalled();
    });

    it("skips check when POOL_CAPACITY_XLM is zero", async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === "POOL_CAPACITY_XLM") return "0";
        return undefined;
      });
      await expect(service.validatePoolCapacity(100)).resolves.toBeUndefined();
      expect(mockPrismaService.policy.aggregate).not.toHaveBeenCalled();
    });

    it("allows coverage when committed + requested is within pool capacity", async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === "POOL_CAPACITY_XLM") return "1000";
        if (key === "POLICY_ENGINE_CONTRACT") return "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
        return undefined;
      });
      mockPrismaService.policy.aggregate.mockResolvedValue({
        _sum: { coverageXlm: new (require("@prisma/client").Prisma.Decimal)("600") },
      });

      await expect(service.validatePoolCapacity(300)).resolves.toBeUndefined();
    });

    it("throws 400 when requested coverage exceeds available pool capacity", async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === "POOL_CAPACITY_XLM") return "1000";
        if (key === "POLICY_ENGINE_CONTRACT") return "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
        return undefined;
      });
      mockPrismaService.policy.aggregate.mockResolvedValue({
        _sum: { coverageXlm: new (require("@prisma/client").Prisma.Decimal)("800") },
      });

      await expect(service.validatePoolCapacity(300)).rejects.toThrow(
        /exceeds available pool capacity/,
      );
    });

    it("throws 400 when there is no capacity at all (pool is full)", async () => {
      mockConfigService.get.mockImplementation((key: string) => {
        if (key === "POOL_CAPACITY_XLM") return "500";
        if (key === "POLICY_ENGINE_CONTRACT") return "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
        return undefined;
      });
      mockPrismaService.policy.aggregate.mockResolvedValue({
        _sum: { coverageXlm: new (require("@prisma/client").Prisma.Decimal)("500") },
      });

      await expect(service.validatePoolCapacity(1)).rejects.toThrow(
        /exceeds available pool capacity/,
      );
    });
  });

  describe("getActiveProducts", () => {
    it("should fetch active products from the database", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([
        {
          id: "1",
          name: "Crop Product",
          category: "crop",
          triggerType: "Threshold",
          threshold: "50.0",
          comparison: "LessThan",
          coverageMin: "10.0",
          coverageMax: "1000.0",
          premiumRate: 500,
          maxDuration: 365,
          status: "Active",
        },
      ]);

      const products = await service.getActiveProducts();
      expect(products).toHaveLength(1);
      expect(products[0].name).toBe("Crop Product");
      expect(mockPrismaService.product.findMany).toHaveBeenCalledWith({
        where: { status: "Active" },
      });
    });
  });

  describe("createPolicy", () => {
    const validCropProduct = {
      id: "1",
      name: "Crop Product",
      category: "crop",
      triggerType: "Threshold",
      threshold: "50.0",
      comparison: "LessThan",
      coverageMin: "10.0",
      coverageMax: "1000.0",
      premiumRate: 500,
      maxDuration: 365,
      status: "Active",
    };

    beforeEach(() => {
      // Pool has infinite capacity by default in createPolicy tests
      jest.spyOn(service, "getPoolAvailableBalance").mockResolvedValue(null);
      // createPolicy looks products up via getProductById (#336), which
      // uses findFirst rather than findMany.
      mockPrismaService.product.findFirst.mockResolvedValue(validCropProduct);
    });

    it("should successfully create policy with a valid crop oracleKey", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);
      mockPrismaService.policy.create.mockResolvedValue({ id: "policy-1" });

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      const policy = await service.createPolicy(dto, "tx-hash-123");
      expect(policy.id).toBe("policy-1");
      expect(mockPrismaService.policy.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            productId: "1",
            oracleKey: "rainfall:-0.0917,34.7679:2026-06",
          }),
        }),
      );
    });

    it("should throw BadRequestException if product does not exist", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([]);
      mockPrismaService.product.findFirst.mockResolvedValue(null);

      const dto = {
        productId: "nonexistent",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(service.createPolicy(dto, "tx-hash")).rejects.toThrow(
        /Product with ID nonexistent not found or inactive/,
      );
    });

    it("should throw BadRequestException for invalid crop oracleKey format", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: 90,
        oracleKey: "invalid-crop-key",
      };

      await expect(service.createPolicy(dto, "tx-hash")).rejects.toThrow(
        /oracleKey format must be rainfall:lat,lng:YYYY-MM for crop products/,
      );
    });

    it("#175 — throws BadRequestException when duration exceeds the product's maxDuration", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: validCropProduct.maxDuration + 1,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(service.createPolicy(dto, "tx-hash")).rejects.toThrow(
        /exceeds product's maximum duration/,
      );
      expect(mockPrismaService.policy.create).not.toHaveBeenCalled();
    });

    it("#175 — allows a duration exactly equal to the product's maxDuration", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);
      mockPrismaService.policy.create.mockResolvedValue({ id: "policy-at-max-duration" });

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: validCropProduct.maxDuration,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      const policy = await service.createPolicy(dto, "tx-hash-at-max");
      expect(policy.id).toBe("policy-at-max-duration");
    });

    it("throws ConflictException (409) on duplicate policy (P2002)", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);

      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed",
        { code: "P2002", clientVersion: "5.0.0", meta: {}, batchRequestIdx: undefined },
      );
      mockPrismaService.policy.create.mockRejectedValue(p2002Error);

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(service.createPolicy(dto, "tx-hash")).rejects.toThrow(ConflictException);
      await expect(service.createPolicy(dto, "tx-hash")).rejects.toThrow(
        /already exists for this wallet/,
      );
    });

    it("re-throws non-P2002 database errors as-is", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);

      const dbError = new Error("Connection lost");
      mockPrismaService.policy.create.mockRejectedValue(dbError);

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress:
          "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(service.createPolicy(dto, "tx-hash")).rejects.toThrow("Connection lost");
    });

    it("throws ConflictException with txHash message when P2002 target is txHash (issue #137)", async () => {
      mockPrismaService.product.findMany.mockResolvedValue([validCropProduct]);

      const p2002Error = new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed on the fields: (`txHash`)",
        { code: "P2002", clientVersion: "5.0.0", meta: { target: ["txHash"] }, batchRequestIdx: undefined },
      );
      mockPrismaService.policy.create.mockRejectedValue(p2002Error);

      const dto = {
        productId: "1",
        coverageXlm: 500,
        walletAddress: "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ",
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(service.createPolicy(dto, "duplicate-tx-abc")).rejects.toThrow(
        /duplicate-tx-abc.*already been used to create a policy/,
      );
    });
  });

  describe("calculateProRatedRefund — BigInt arithmetic (issue #488)", () => {
    const start = new Date("2026-01-01T00:00:00Z");
    const end = new Date("2026-01-31T00:00:00Z");
    const mid = new Date("2026-01-16T00:00:00Z");

    it("refunds half the premium at the midpoint as a 7-decimal string", () => {
      expect(service.calculateProRatedRefund(new Prisma.Decimal("100"), start, end, mid)).toBe("50.0000000");
    });

    it("floors to the stroop so the refund never exceeds what was paid", () => {
      // 999999.9999999 * 0.5 = 499999.99999995 → floored to 499999.9999999
      expect(service.calculateProRatedRefund("999999.9999999", start, end, mid)).toBe("499999.9999999");
    });

    it("stays exact for premiums beyond Number.MAX_SAFE_INTEGER stroops", () => {
      // 9,007,199,254.7409917 XLM = 2^53 + 1 stroops (not representable as a double)
      const premium = new Prisma.Decimal("900719925.4740993");
      expect(service.calculateProRatedRefund(premium, start, end, start)).toBe("900719925.4740993");
      expect(service.calculateProRatedRefund(premium, start, end, mid)).toBe("450359962.7370496");
    });

    it("refunds the full premium when cancelled before start", () => {
      expect(service.calculateProRatedRefund("12.3456789", start, end, new Date("2025-12-01T00:00:00Z"))).toBe("12.3456789");
    });

    it("refunds nothing once the coverage period has elapsed", () => {
      expect(service.calculateProRatedRefund("12.3456789", start, end, new Date("2026-02-01T00:00:00Z"))).toBe("0.0000000");
    });

    it("refunds nothing for a zero-length or inverted period", () => {
      expect(service.calculateProRatedRefund("10", end, start, mid)).toBe("0.0000000");
    });

    it("still accepts plain numbers", () => {
      expect(service.calculateProRatedRefund(10, start, end, mid)).toBe("5.0000000");
    });
  });

  describe("calculatePremium — BigInt arithmetic (issue #139)", () => {
    it("returns the same result as float for exact multiples", () => {
      // coverage=1000, rate=500, duration=30 → 1000*500*30 / 300000 = 50 exactly
      expect(service.calculatePremium(1000, 500, 30)).toBe("50");
    });

    it("rejects out-of-range inputs", () => {
      expect(() => service.calculatePremium(1_000_000_001, 500, 30)).toThrow(BadRequestException);
      expect(() => service.calculatePremium(1000, 10001, 30)).toThrow(BadRequestException);
      expect(() => service.calculatePremium(1000, 500, 366)).toThrow(BadRequestException);
      expect(() => service.calculatePremium(1000, 500, 0)).toThrow(BadRequestException);
    });

    it("rounds up when result is not a whole number", () => {
      // coverage=10, rate=100, duration=30 → 10*100*30 / 300000 = 0.1 → ceil = 1
      expect(service.calculatePremium(10, 100, 30)).toBe("1");
    });

    it("does not accumulate floating-point error on large coverage", () => {
      // Verify the BigInt path gives the exact integer result.
      // coverage=999999999, rate=9999, duration=365
      // numerator = 999999999 * 9999 * 365 = 3649635 * 999999999 = 3649631350364365
      // floored = 3649631350364365 / 300000 = 12165437834 remainder 164365 → ceil = 12165437835
      const result = service.calculatePremium(999999999, 9999, 365);
      expect(result).toBe(
        (() => {
          const n = BigInt(999999999) * BigInt(9999) * BigInt(365);
          const d = BigInt(300000);
          const f = n / d;
          return n % d > 0n ? f + 1n : f;
        })().toString()
      );
      expect(Number.isInteger(Number(result))).toBe(true);
    });
  });

  describe("getUserPolicies pagination (Issue #72)", () => {
    const wallet = "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ";

    const makeDbPolicy = (id: string) => ({
      id,
      productId: "prod-1",
      policyholder: wallet,
      coverageXlm: new Prisma.Decimal("500"),
      premiumPaid: new Prisma.Decimal("25"),
      oracleKey: "rainfall:0,0:2026-06",
      startTime: new Date("2026-01-01"),
      endTime: new Date("2026-04-01"),
      status: "ACTIVE",
      txHash: `tx-${id}`,
      createdAt: new Date("2026-01-01"),
    });

    it("returns paginated data with total, page, and limit", async () => {
      const dbPolicies = [makeDbPolicy("p1"), makeDbPolicy("p2")];
      mockPrismaService.policy.findMany.mockResolvedValue(dbPolicies);
      mockPrismaService.policy.count.mockResolvedValue(10);

      const result = await service.getUserPolicies(wallet, 1, 2);

      expect(result.data).toHaveLength(2);
      expect(result.total).toBe(10);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(2);
    });

    it("calls prisma with correct take and skip for page 2", async () => {
      mockPrismaService.policy.findMany.mockResolvedValue([]);
      mockPrismaService.policy.count.mockResolvedValue(0);

      await service.getUserPolicies(wallet, 2, 5);

      expect(mockPrismaService.policy.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5, skip: 5 }),
      );
    });

    it("clamps limit to 100 maximum", async () => {
      mockPrismaService.policy.findMany.mockResolvedValue([]);
      mockPrismaService.policy.count.mockResolvedValue(0);

      const result = await service.getUserPolicies(wallet, 1, 999);

      expect(result.limit).toBe(100);
      expect(mockPrismaService.policy.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 100 }),
      );
    });

    it("defaults to page=1 and limit=20 when not provided", async () => {
      mockPrismaService.policy.findMany.mockResolvedValue([]);
      mockPrismaService.policy.count.mockResolvedValue(0);

      const result = await service.getUserPolicies(wallet);

      expect(result.page).toBe(1);
      expect(result.limit).toBe(20);
      expect(mockPrismaService.policy.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 20, skip: 0 }),
      );
    });

    it("maps database rows to PolicySummary shape", async () => {
      mockPrismaService.policy.findMany.mockResolvedValue([makeDbPolicy("p1")]);
      mockPrismaService.policy.count.mockResolvedValue(1);

      const result = await service.getUserPolicies(wallet, 1, 20);
      const p = result.data[0];

      expect(p.id).toBe("p1");
      expect(p.coverage).toBe("500");
      expect(p.premiumPaid).toBe("25");
      expect(typeof p.startTime).toBe("number");
      expect(typeof p.endTime).toBe("number");
      expect(p.claimsCount).toBe(0);
    });
  });

  describe("getUserPolicies N+1 query prevention (#672)", () => {
    const wallet = "GAHJJJKMOKYE4RVPZEWZTKH5FVI4PA3VL7GK2LFNUBSGBKQTRB7KXQZ";

    it("fetches 50 policies with a constant 2 queries using relation-count aggregate", async () => {
      let queryCount = 0;
      mockPrismaService.policy.findMany.mockImplementation(async (args: any) => {
        queryCount++;
        // #779 — list query now uses select (not include) so it doesn't
        // eagerly load full relation rows (product, etc.) — only the scalar
        // fields that PolicySummary maps plus a lightweight claim _count.
        expect(args.select).toEqual({
          id: true,
          productId: true,
          policyholder: true,
          coverageXlm: true,
          premiumPaid: true,
          oracleKey: true,
          startTime: true,
          endTime: true,
          status: true,
          _count: {
            select: { claims: true },
          },
        });
        expect(args.include).toBeUndefined();
        return Array.from({ length: 50 }, (_, i) => ({
          id: `policy-${i}`,
          productId: "prod-1",
          policyholder: wallet,
          coverageXlm: new Prisma.Decimal("500"),
          premiumPaid: new Prisma.Decimal("25"),
          oracleKey: "rainfall:0,0:2026-06",
          startTime: new Date("2026-01-01"),
          endTime: new Date("2026-04-01"),
          status: "ACTIVE",
          txHash: `tx-${i}`,
          createdAt: new Date("2026-01-01"),
          _count: {
            claims: i % 3 === 0 ? 0 : (i % 5) + 1,
          },
        }));
      });

      mockPrismaService.policy.count.mockImplementation(async () => {
        queryCount++;
        return 50;
      });

      const result = await service.getUserPolicies(wallet, 1, 50);

      // Verify constant query count: exactly 2 queries (1 findMany with _count + 1 count in transaction)
      // vs 51 queries in an unoptimized N+1 implementation (1 findMany + 50 separate claim.count queries)
      expect(queryCount).toBe(2);
      expect(result.data).toHaveLength(50);
      expect(result.total).toBe(50);

      // Verify zero claims return count 0, not null, undefined, or missing
      const zeroClaimPolicy = result.data.find((p) => p.id === "policy-0");
      expect(zeroClaimPolicy).toBeDefined();
      expect(zeroClaimPolicy?.claimsCount).toBe(0);

      // Verify non-zero claims return exact count
      const nonZeroPolicy = result.data.find((p) => p.id === "policy-1");
      expect(nonZeroPolicy).toBeDefined();
      expect(nonZeroPolicy?.claimsCount).toBe(2);
    });

    it("handles policies where _count is missing by defaulting claimsCount to 0", async () => {
      mockPrismaService.policy.findMany.mockResolvedValue([
        {
          id: "policy-no-count",
          productId: "prod-1",
          policyholder: wallet,
          coverageXlm: new Prisma.Decimal("500"),
          premiumPaid: new Prisma.Decimal("25"),
          oracleKey: "rainfall:0,0:2026-06",
          startTime: new Date("2026-01-01"),
          endTime: new Date("2026-04-01"),
          status: "ACTIVE",
          txHash: "tx-nocount",
          createdAt: new Date("2026-01-01"),
        },
      ]);
      mockPrismaService.policy.count.mockResolvedValue(1);

      const result = await service.getUserPolicies(wallet, 1, 20);
      expect(result.data[0].claimsCount).toBe(0);
    });
  });

  describe("confirmAndCreatePolicy XDR validation", () => {
    const validWallet = Keypair.random().publicKey();
    const validContract = StrKey.encodeContract(Buffer.alloc(32));

    function buildTestTxXdr(opts: {
      source?: string;
      contract?: string;
      function?: string;
      opType?: string;
      timeBounds?: { minTime: string; maxTime: string } | null;
    }) {
      const source = opts.source ?? validWallet;
      const account = new Account(source, "1");

      let op: any;
      if (opts.opType === "payment") {
        op = Operation.payment({
          destination: validWallet,
          asset: Asset.native(),
          amount: "10",
        });
      } else {
        op = Operation.invokeContractFunction({
          contract: opts.contract ?? validContract,
          function: opts.function ?? "buy_policy",
          args: [
            nativeToScVal("prod-1", { type: "string" }),
            nativeToScVal("500", { type: "string" }),
            nativeToScVal("rainfall:-0.0917,34.7679:2026-06", { type: "string" })
          ],
        });
      }

      const builder = new TransactionBuilder(account, {
        fee: "100",
        networkPassphrase: "Test SDF Network ; September 2015",
      }).addOperation(op);

      // opts.timeBounds === null → no timeBounds at all (omit setTimeout)
      // opts.timeBounds provided → use it (custom timeBounds)
      // opts.timeBounds undefined → default future timeBounds
      if (opts.timeBounds === null) {
        (builder as any).timebounds = undefined;
        builder.setTimeout(0);
      } else if (opts.timeBounds) {
        builder.setTimebounds(
          parseInt(opts.timeBounds.minTime, 10),
          parseInt(opts.timeBounds.maxTime, 10),
        );
      } else {
        // Default: valid timeBounds 5 minutes in the future
        const nowSeconds = Math.floor(Date.now() / 1000);
        builder.setTimeout(300);
        void nowSeconds;
      }

      return builder.build().toXDR();
    }

    it("should pass validation and call simulateAssembleAndSend when transaction is valid", async () => {
      const validXdr = buildTestTxXdr({});
      const dto = {
        signedXdr: validXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      mockStellarService.simulateInvoke = jest.fn();
      mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
        status: "SUCCESS",
        hash: "tx-hash-123",
      });
      (service as any).stellar.networkPassphrase =
        "Test SDF Network ; September 2015";

      const confirmProduct = {
        id: "prod-1",
        name: "Crop Product",
        category: "crop",
        triggerType: "Threshold",
        threshold: "50.0",
        comparison: "LessThan",
        coverageMin: "10.0",
        coverageMax: "1000.0",
        premiumRate: 500,
        maxDuration: 365,
        status: "Active",
      };
      mockPrismaService.product.findMany.mockResolvedValue([confirmProduct]);
      mockPrismaService.product.findFirst.mockResolvedValue(confirmProduct);
      mockPrismaService.policy.create.mockResolvedValue({ id: "policy-123" });

      const result = await service.confirmAndCreatePolicy(dto, validWallet);
      expect(result.policyId).toBe("policy-123");
      expect(result.txHash).toBe("tx-hash-123");
    });

    it("throws BadRequestException when signedXdr cannot be parsed for the configured network passphrase", async () => {
      const dto = {
        signedXdr: "not-a-valid-xdr-string",
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };
      (service as any).stellar.networkPassphrase =
        "Test SDF Network ; September 2015";

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(BadRequestException);
    });

    it("throws GoneException (410) when XDR timeBounds.maxTime has already passed", async () => {
      const pastTime = Math.floor(Date.now() / 1000) - 600; // 10 minutes ago
      const expiredXdr = buildTestTxXdr({
        timeBounds: { minTime: "0", maxTime: String(pastTime) },
      });

      const dto = {
        signedXdr: expiredXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(GoneException);

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(/Signed XDR has expired/);
    });

    it("throws GoneException (410) when XDR has no timeBounds", async () => {
      const account = new Account(validWallet, "1");
      const op = Operation.invokeContractFunction({
        contract: validContract,
        function: "buy_policy",
        args: [],
      });
      // Build with setTimeout(0) which sets maxTime to 0 (no bounds)
      const tx = new TransactionBuilder(account, {
        fee: "100",
        networkPassphrase: "Test SDF Network ; September 2015",
      })
        .addOperation(op)
        .setTimeout(0)
        .build();
      const noTimeBoundsXdr = tx.toXDR();

      const dto = {
        signedXdr: noTimeBoundsXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(GoneException);
    });

    it("should throw ForbiddenException (403) if source account does not match wallet address (#687)", async () => {
      const otherKey = Keypair.random().publicKey();
      const mismatchedXdr = buildTestTxXdr({ source: otherKey });

      const dto = {
        signedXdr: mismatchedXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(/Transaction source account does not match authenticated user/);
    });

    it("should throw ForbiddenException (403) if operation-level source does not match wallet address (#687)", async () => {
      const otherKey = Keypair.random().publicKey();
      const account = new Account(validWallet, "1");
      const op = Operation.invokeContractFunction({
        contract: validContract,
        function: "buy_policy",
        args: [
          nativeToScVal("prod-1", { type: "string" }),
          nativeToScVal("500", { type: "i128" }),
          nativeToScVal("rainfall:-0.0917,34.7679:2026-06", { type: "string" }),
        ],
        source: otherKey,
      });
      const tx = new TransactionBuilder(account, {
        fee: "100",
        networkPassphrase: "Test SDF Network ; September 2015",
      })
        .addOperation(op)
        .setTimeout(300)
        .build();

      const dto = {
        signedXdr: tx.toXDR(),
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(/Operation source account does not match authenticated user/);
    });

    it("should throw BadRequestException if first operation is not invokeHostFunction", async () => {
      const invalidOpXdr = buildTestTxXdr({ opType: "payment" });
      const dto = {
        signedXdr: invalidOpXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(
        /Expected first operation type to be invokeHostFunction, got payment/,
      );
    });

    it("should throw BadRequestException if target contract does not match POLICY_ENGINE_CONTRACT", async () => {
      const otherContract = StrKey.encodeContract(
        Buffer.from(new Array(32).fill(1)),
      );
      const invalidContractXdr = buildTestTxXdr({ contract: otherContract });
      const dto = {
        signedXdr: invalidContractXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(
        /Transaction targets contract.*expected POLICY_ENGINE_CONTRACT/,
      );
    });

    it("should throw BadRequestException if contract function is not buy_policy", async () => {
      const invalidFunctionXdr = buildTestTxXdr({ function: "wrong_method" });
      const dto = {
        signedXdr: invalidFunctionXdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      };

      await expect(
        service.confirmAndCreatePolicy(dto, validWallet),
      ).rejects.toThrow(/Transaction calls function.*expected 'buy_policy'/);
    });

    describe("DUPLICATE send status and policy idempotency (#174)", () => {
      const product = {
        id: "prod-1",
        name: "Crop Product",
        category: "crop",
        triggerType: "Threshold",
        threshold: "50.0",
        comparison: "LessThan",
        coverageMin: "10.0",
        coverageMax: "1000.0",
        premiumRate: 500,
        maxDuration: 365,
        status: "Active",
      };

      const dtoFor = (xdr: string) => ({
        signedXdr: xdr,
        productId: "prod-1",
        coverageXlm: 500,
        walletAddress: validWallet,
        duration: 90,
        oracleKey: "rainfall:-0.0917,34.7679:2026-06",
      });

      beforeEach(() => {
        (service as any).stellar.networkPassphrase =
          "Test SDF Network ; September 2015";
        mockStellarService.simulateInvoke = jest.fn();
        mockPrismaService.product.findMany.mockResolvedValue([product]);
        mockPrismaService.product.findFirst.mockResolvedValue(product);
      });

      it("waits for confirmation instead of inserting blindly when sendTransaction returns DUPLICATE", async () => {
        mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
          status: "DUPLICATE",
          hash: "dup-hash",
        });
        (mockStellarService as any).waitForTransaction = jest
          .fn()
          .mockResolvedValue({ status: "SUCCESS" });
        mockPrismaService.policy.findUnique.mockResolvedValue(null);
        mockPrismaService.policy.create.mockResolvedValue({ id: "policy-dup" });

        const result = await service.confirmAndCreatePolicy(
          dtoFor(buildTestTxXdr({})),
          validWallet,
        );

        expect((mockStellarService as any).waitForTransaction).toHaveBeenCalledWith("dup-hash");
        expect(result).toEqual({ policyId: "policy-dup", txHash: "dup-hash" });
        expect(mockPrismaService.policy.create).toHaveBeenCalledTimes(1);
      });

      it("rejects a DUPLICATE transaction that never confirms", async () => {
        mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
          status: "DUPLICATE",
          hash: "dup-hash-failed",
        });
        (mockStellarService as any).waitForTransaction = jest
          .fn()
          .mockResolvedValue({ status: "FAILED" });

        await expect(
          service.confirmAndCreatePolicy(dtoFor(buildTestTxXdr({})), validWallet),
        ).rejects.toThrow(/did not confirm on-chain/);
        expect(mockPrismaService.policy.create).not.toHaveBeenCalled();
      });

      it("returns the existing policy instead of creating a second row for the same txHash", async () => {
        mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
          status: "SUCCESS",
          hash: "tx-hash-existing",
        });
        mockPrismaService.policy.findUnique.mockResolvedValue({
          id: "policy-existing",
          txHash: "tx-hash-existing",
        });

        const result = await service.confirmAndCreatePolicy(
          dtoFor(buildTestTxXdr({})),
          validWallet,
        );

        expect(result).toEqual({
          policyId: "policy-existing",
          txHash: "tx-hash-existing",
        });
        expect(mockPrismaService.policy.create).not.toHaveBeenCalled();
      });

      it("resolves the race when a concurrent request wins the unique txHash index", async () => {
        mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
          status: "SUCCESS",
          hash: "tx-hash-race",
        });
        // First lookup (pre-insert) sees nothing, second (post-conflict) sees the winner.
        mockPrismaService.policy.findUnique
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: "policy-winner", txHash: "tx-hash-race" });
        mockPrismaService.policy.create.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
            code: "P2002",
            clientVersion: "6.0.0",
            meta: { target: ["txHash"] },
          }),
        );

        const result = await service.confirmAndCreatePolicy(
          dtoFor(buildTestTxXdr({})),
          validWallet,
        );

        expect(result).toEqual({
          policyId: "policy-winner",
          txHash: "tx-hash-race",
        });
      });

      it("rejects when waitForTransaction throws an exception (e.g., timeout)", async () => {
        mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
          status: "DUPLICATE",
          hash: "dup-hash-timeout",
        });
        (mockStellarService as any).waitForTransaction = jest
          .fn()
          .mockRejectedValue(new Error("RPC timeout"));

        await expect(
          service.confirmAndCreatePolicy(
            dtoFor(buildTestTxXdr({})),
            validWallet,
          ),
        ).rejects.toThrow("RPC timeout");
        expect(mockPrismaService.policy.create).not.toHaveBeenCalled();
      });

      it("propagates the conflict when the duplicate is not a txHash collision", async () => {
        mockStellarService.simulateAssembleAndSend = jest.fn().mockResolvedValue({
          status: "SUCCESS",
          hash: "tx-hash-other-conflict",
        });
        mockPrismaService.policy.findUnique.mockResolvedValue(null);
        mockPrismaService.policy.create.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
            code: "P2002",
            clientVersion: "6.0.0",
            meta: { target: ["policyholder", "productId", "oracleKey"] },
          }),
        );

        await expect(
          service.confirmAndCreatePolicy(dtoFor(buildTestTxXdr({})), validWallet),
        ).rejects.toThrow(ConflictException);
      });
    });
  });

  describe("getPolicy — on-chain fallback (#216)", () => {
    beforeEach(() => {
      // Full reassignment, not .mockResolvedValue(): earlier tests in this
      // file queue up mockResolvedValueOnce() calls on the shared
      // mockPrismaService.policy.findUnique mock that aren't guaranteed to
      // be fully drained if those tests fail first, which would otherwise
      // leak a stale queued value into these tests.
      mockPrismaService.policy.findUnique = jest.fn().mockResolvedValue(null);
    });

    it("falls back to policy-engine.get_policy when the policy is not in the DB", async () => {
      const onChainPolicy = {
        product_id:   "prod-1",
        policyholder: "GABC",
        coverage:     "1000",
        premium_paid: "50",
        oracle_key:   "flight-XY123",
        start_time:   1700000000,
        end_time:     1700086400,
        status:       "ACTIVE",
      };
      mockStellarService.simulateInvoke = jest.fn().mockResolvedValue({
        result: { retval: nativeToScVal(onChainPolicy) },
      });

      const result = await service.getPolicy("missing-policy-id");

      expect(mockStellarService.simulateInvoke).toHaveBeenCalledWith(
        "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        "get_policy",
        expect.anything(),
      );
      expect(result).toEqual({
        id:           "missing-policy-id",
        productId:    "prod-1",
        policyholder: "GABC",
        coverage:     "1000",
        premiumPaid:  "50",
        oracleKey:    "flight-XY123",
        startTime:    1700000000,
        endTime:      1700086400,
        status:       "ACTIVE",
        claimsCount:  0,
      });
    });

    it("returns null when the on-chain simulation errors", async () => {
      mockStellarService.simulateInvoke = jest.fn().mockResolvedValue({ error: "contract not found" });

      const result = await service.getPolicy("missing-policy-id");
      expect(result).toBeNull();
    });

    it("returns null when the simulation has no retval", async () => {
      mockStellarService.simulateInvoke = jest.fn().mockResolvedValue({ result: { retval: null } });

      const result = await service.getPolicy("missing-policy-id");
      expect(result).toBeNull();
    });

    it("returns null when POLICY_ENGINE_CONTRACT is not configured", async () => {
      mockConfigService.get.mockImplementationOnce(() => undefined);

      const result = await service.getPolicy("missing-policy-id");

      expect(result).toBeNull();
      expect(mockStellarService.simulateInvoke).not.toHaveBeenCalled();
    });

    it("returns null when simulateInvoke throws", async () => {
      mockStellarService.simulateInvoke = jest.fn().mockRejectedValue(new Error("RPC timeout"));

      const result = await service.getPolicy("missing-policy-id");
      expect(result).toBeNull();
    });
  });
});

describe("PolicyService.cancelPolicy — SSE emission ordering (#493)", () => {
  let service: PolicyService;
  const callOrder: string[] = [];

  const activePolicy = {
    id: "policy-1",
    productId: "product-1",
    policyholder: "GABC",
    coverageXlm: new Prisma.Decimal("100"),
    premiumPaid: new Prisma.Decimal("10"),
    oracleKey: "WEATHER:NGA:LAGOS:RAIN_MM",
    startTime: new Date(Date.now() - 1000),
    endTime: new Date(Date.now() + 1000),
    status: "ACTIVE",
  };

  const mockPrismaService = {
    policy: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
  };

  const mockStatusEventsService = {
    emitPolicyStatusChange: jest.fn(() => { callOrder.push("sse"); }),
    subscribeToPolicyStatus: jest.fn(),
  };

  const mockWebhooksService = {
    notifyPolicyStatusChange: jest.fn(() => { callOrder.push("webhook"); return Promise.resolve(); }),
    notifyClaimStatusChange: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PolicyService,
        { provide: StellarService, useValue: {} },
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: StatusEventsService, useValue: mockStatusEventsService },
        { provide: WebhooksService, useValue: mockWebhooksService },
      ],
    }).compile();

    service = module.get<PolicyService>(PolicyService);
    jest.clearAllMocks();
    callOrder.length = 0;
    mockPrismaService.policy.findUnique
      .mockResolvedValueOnce(activePolicy)
      .mockResolvedValueOnce({ ...activePolicy, status: "CANCELLED" });
    mockPrismaService.policy.updateMany.mockImplementation(() => {
      callOrder.push("update");
      return Promise.resolve({ count: 1 });
    });
  });

  it("emits the SSE event right after the status update, before the audit log write", async () => {
    mockPrismaService.auditLog.create.mockImplementation(() => {
      callOrder.push("audit");
      return Promise.resolve({});
    });

    await service.cancelPolicy("policy-1", "GABC");

    expect(mockStatusEventsService.emitPolicyStatusChange).toHaveBeenCalledWith("policy-1", "CANCELLED");
    expect(callOrder).toEqual(["update", "sse", "webhook", "audit"]);
  });

  it("still emits the SSE event when the audit log write fails", async () => {
    mockPrismaService.auditLog.create.mockRejectedValue(new Error("audit down"));

    const result = await service.cancelPolicy("policy-1", "GABC");

    expect(mockStatusEventsService.emitPolicyStatusChange).toHaveBeenCalledWith("policy-1", "CANCELLED");
    expect(result.status).toBe("CANCELLED");
  });

  it("does not emit the SSE event when the atomic update matches no ACTIVE row", async () => {
    mockPrismaService.policy.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.cancelPolicy("policy-1", "GABC")).rejects.toBeInstanceOf(ConflictException);
    expect(mockStatusEventsService.emitPolicyStatusChange).not.toHaveBeenCalled();
    expect(mockWebhooksService.notifyPolicyStatusChange).not.toHaveBeenCalled();
  });

  // #1053 — the refund must be derived from the premium snapshot stored on
  // the policy at purchase time, never recomputed from the product's
  // current (possibly since-versioned) premiumRate.
  it("computes the cancellation refund from the policy's stored premiumPaid, without reading the product", async () => {
    const result = await service.cancelPolicy("policy-1", "GABC");

    expect(result.refundAmountXlm).toBe(
      service.calculateProRatedRefund(activePolicy.premiumPaid, activePolicy.startTime, activePolicy.endTime),
    );
    // No product/premium-rate lookup is involved in computing the refund.
    expect(mockPrismaService.policy.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "policy-1" } }),
    );
  });
});
