import { describe, expect, it, jest } from "@jest/globals";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import { ledgerFilters, PaymentLedgerService } from "./payment-ledger.service";
import type { PaymentLedgerAccessService } from "./payment-ledger-access.service";
import type { PaymentGatewayService } from "./payment-gateway.service";

describe("Payment ledger filtering and API enforcement", () => {
  it("uses inclusive Nairobi calendar dates", () => {
    const { where } = ledgerFilters({ from: "2026-10-15", to: "2026-10-15" });
    expect(where.receivedAt).toEqual({
      gte: new Date("2026-10-14T21:00:00Z"),
      lt: new Date("2026-10-15T21:00:00Z"),
    });
  });

  it.each([
    { from: "2026-10-16", to: "2026-10-15" },
    { from: "2026-02-30" },
    { pageSize: "101" },
    { status: "paid" },
  ])("rejects invalid filters %p", (query) => {
    expect(() => ledgerFilters(query)).toThrow(BadRequestException);
  });

  it("combines payment and routing filters without treating a failed delivery as a failed payment", () => {
    expect(
      ledgerFilters({
        paymentStatus: "succeeded",
        status: "failed",
        system: "Shop",
        review: "true",
      }).where,
    ).toEqual({
      paymentStatus: "succeeded",
      processingStatus: "failed",
      systemName: "Shop",
      requiresReview: true,
    });
  });

  it("blocks database reads, exports, and gateway writes before performing any operation", async () => {
    const access = {
      assert: jest.fn<() => Promise<void>>().mockRejectedValue(new ForbiddenException()),
    } as unknown as PaymentLedgerAccessService;
    const gateway = { request: jest.fn() } as unknown as PaymentGatewayService;
    const service = new PaymentLedgerService({} as PrismaService, access, gateway);
    const user = {
      id: "staff",
      email: "staff@example.com",
      roles: [] as [],
      departmentId: null,
    };
    await expect(service.list(user, {})).rejects.toThrow(ForbiddenException);
    await expect(service.csv(user, {})).rejects.toThrow(ForbiddenException);
    await expect(service.bridge(user, "applications/", "POST", {})).rejects.toThrow(
      ForbiddenException,
    );
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("filters by gateway source, provider and the card channel", () => {
    expect(
      ledgerFilters({ source: "amsol-pay", provider: "paystack", channel: "card" }).where,
    ).toEqual({ source: "amsol-pay", provider: "paystack", channel: "card" });
    expect(() => ledgerFilters({ source: "bank" })).toThrow(BadRequestException);
  });

  describe("gateway routing", () => {
    const user = { id: "staff", email: "staff@example.com", roles: [] as [], departmentId: null };
    const access = {
      assert: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    } as unknown as PaymentLedgerAccessService;
    const audit = {
      create: jest.fn<() => Promise<{ id: string }>>().mockResolvedValue({ id: "a" }),
      update: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
    };
    const entry = { findUnique: jest.fn<(input: unknown) => Promise<unknown>>() };
    const prisma = { auditLog: audit, paymentLedgerEntry: entry } as unknown as PrismaService;
    const request = jest.fn<(...args: unknown[]) => Promise<unknown>>();
    const gateway = {
      request,
      isConfigured: () => true,
    } as unknown as PaymentGatewayService;
    const service = new PaymentLedgerService(prisma, access, gateway);

    it("sends entry actions to the gateway that owns the payment and rejects foreign actions", async () => {
      request.mockResolvedValue({ ok: true });
      entry.findUnique.mockResolvedValue({ source: "amsol-pay" });
      await service.entryAction(user, "id-1", "refund", { reason: "Customer request" });
      expect(request).toHaveBeenLastCalledWith(
        "events/id-1/refund/",
        "POST",
        expect.objectContaining({ data: { reason: "Customer request" } }),
        "amsol-pay",
      );
      await expect(service.entryAction(user, "id-1", "allocate", {})).rejects.toThrow(
        BadRequestException,
      );
      entry.findUnique.mockResolvedValue({ source: "water-paybill" });
      await expect(service.entryAction(user, "id-2", "refund", {})).rejects.toThrow(
        BadRequestException,
      );
    });

    it("lists systems from every gateway and reports an unreachable one", async () => {
      request.mockImplementation(async (...args: unknown[]) => {
        if (args[3] === "amsol-pay") throw new Error("down");
        return [{ id: "w", name: "Water" }];
      });
      const result = await service.applications(user);
      expect(result.data).toEqual([expect.objectContaining({ id: "w", source: "water-paybill" })]);
      expect(result.unavailable).toEqual(["Amsol Pay cards"]);
    });

    it("registers card systems on Amsol Pay without a paybill", async () => {
      request.mockResolvedValue({ id: "new" });
      await service.createApplication(user, {
        source: "amsol-pay",
        name: "Jobs",
        paybill: "123456",
      });
      expect(request).toHaveBeenLastCalledWith(
        "applications/",
        "POST",
        expect.objectContaining({ data: { name: "Jobs" } }),
        "amsol-pay",
      );
    });
  });
});
