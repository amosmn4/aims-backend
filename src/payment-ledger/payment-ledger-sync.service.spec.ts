import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PrismaService } from "../prisma/prisma.service";
import { ConfigService } from "@nestjs/config";
import { PaymentGatewayService } from "./payment-gateway.service";
import { PaymentLedgerSyncService } from "./payment-ledger-sync.service";

const snapshot = {
  id: "550e8400-e29b-41d4-a716-446655440000",
  receipt: "MPESA123",
  paybill: "123456",
  reference: "SHOP-123",
  amount: "120.00",
  currency: "KES",
  direction: "in",
  channel: "stk",
  payment_status: "succeeded",
  status: "succeeded",
  destination: "external",
  destination_name: "Website Shop",
  application_code: "shop",
  payer_name: "Buyer",
  payer_phone: "254700000000",
  requires_review: false,
  transaction_at: null,
  received_at: "2026-10-15T10:00:00Z",
  raw_payload: { original: "retained" },
  notifications: [{ source: "stk" }],
  dispatch: null,
};

describe("Durable AIMS ledger synchronization", () => {
  const request =
    jest.fn<(path: string, method?: string, body?: unknown, source?: string) => Promise<unknown>>();
  const state = {
    upsert: jest.fn<(input: unknown) => Promise<unknown>>(),
    updateMany: jest.fn<(input: unknown) => Promise<{ count: number }>>(),
    findUnique: jest.fn(),
  };
  const entries = {
    upsert: jest.fn<(input: unknown) => Promise<unknown>>(),
    updateMany: jest.fn<(input: unknown) => Promise<{ count: number }>>(),
  };
  const tx = { paymentLedgerSync: state, paymentLedgerEntry: entries };
  const prisma = {
    ...tx,
    $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) =>
      callback(tx),
    ),
  } as unknown as PrismaService;
  const configured = new Set(["water-paybill"]);
  const service = new PaymentLedgerSyncService(prisma, {
    configured: true,
    isConfigured: (source: string) => configured.has(source),
    request,
  } as unknown as PaymentGatewayService);
  beforeEach(() => {
    jest.clearAllMocks();
    configured.clear();
    configured.add("water-paybill");
    state.updateMany.mockResolvedValue({ count: 1 });
    entries.upsert.mockResolvedValue({});
    entries.updateMany.mockResolvedValue({ count: 1 });
  });

  function batch(sequence = "9007199254740993") {
    return { changes: [{ sequence, event_id: snapshot.id, snapshot }] };
  }

  it("stores full payloads and exact sequence numbers before acknowledging", async () => {
    request.mockImplementation(async (path, method) => {
      if (method === "POST") {
        expect(entries.upsert).toHaveBeenCalled();
        return {};
      }
      return request.mock.calls.filter((call) => call[1] !== "POST").length === 1
        ? batch()
        : { changes: [] };
    });
    expect(await service.sync()).toMatchObject({ configured: true, imported: 1 });
    expect(entries.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          sourceSequence: 9007199254740993n,
          snapshot: expect.objectContaining({
            raw_payload: snapshot.raw_payload,
            notifications: snapshot.notifications,
          }),
        }),
      }),
    );
    expect(request).toHaveBeenCalledWith(
      "changes/",
      "POST",
      { acknowledged: ["9007199254740993"] },
      "water-paybill",
    );
    expect(entries.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ sourceSequence: 9007199254740993n }),
      }),
    );
  });

  it("does not acknowledge when persistence fails", async () => {
    request.mockResolvedValue(batch());
    entries.upsert.mockRejectedValueOnce(new Error("Database unavailable"));
    await expect(service.sync()).rejects.toThrow("Database unavailable");
    expect(request.mock.calls.some((call) => call[1] === "POST")).toBe(false);
    expect(state.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { leaseToken: null, leaseUntil: null } }),
    );
  });

  it("imports a late commit even when its queue ID is lower than an earlier batch", async () => {
    request
      .mockResolvedValueOnce(batch("2"))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        changes: [
          {
            ...batch("1").changes[0],
            snapshot: { ...snapshot, payer_name: "Latest committed name" },
          },
        ],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ changes: [] });
    expect(await service.sync()).toMatchObject({ configured: true, imported: 2 });
    expect(entries.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: snapshot.id },
        update: expect.objectContaining({
          sourceSequence: 1n,
          payerName: "Latest committed name",
        }),
      }),
    );
    expect(request).toHaveBeenCalledWith(
      "changes/",
      "POST",
      { acknowledged: ["1"] },
      "water-paybill",
    );
  });

  it("does not persist or acknowledge after losing the worker lease", async () => {
    request.mockResolvedValue(batch());
    state.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(service.sync()).rejects.toThrow("lease expired");
    expect(entries.upsert).not.toHaveBeenCalled();
    expect(request.mock.calls.some((call) => call[1] === "POST")).toBe(false);
  });

  it("holds malformed snapshots at the gateway and reports them without blocking the feed", async () => {
    request.mockResolvedValue({
      changes: [{ ...batch().changes[0], snapshot: { ...snapshot, amount: "invalid" } }],
    });
    expect(await service.sync()).toMatchObject({ imported: 0 });
    expect(entries.upsert).not.toHaveBeenCalled();
    expect(request.mock.calls.some((call) => call[1] === "POST")).toBe(false);
    expect(state.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastError: expect.stringContaining("1 change(s)") }),
      }),
    );
  });

  it("imports valid changes even when the same batch holds a malformed one", async () => {
    const valid = batch("5").changes[0];
    const invalid = { ...batch("4").changes[0], snapshot: { ...snapshot, channel: "fax" } };
    request.mockImplementation(async (_path, method) =>
      method === "POST"
        ? {}
        : request.mock.calls.filter((call) => call[1] !== "POST").length === 1
          ? { changes: [invalid, valid] }
          : { changes: [invalid] },
    );
    expect(await service.sync()).toMatchObject({ imported: 1 });
    expect(request).toHaveBeenCalledWith(
      "changes/",
      "POST",
      { acknowledged: ["5"] },
      "water-paybill",
    );
  });

  it("stores Amsol Pay card payments with provider, source and refunds", async () => {
    configured.clear();
    configured.add("amsol-pay");
    const card = {
      ...snapshot,
      id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      receipt: "4099260516",
      provider: "paystack",
      channel: "card",
      paybill: "",
      refunded_amount: "20.00",
    };
    request.mockImplementation(async (_path, method) =>
      method === "POST"
        ? {}
        : request.mock.calls.filter((call) => call[1] !== "POST").length === 1
          ? { changes: [{ sequence: "3", event_id: card.id, snapshot: card }] }
          : { changes: [] },
    );
    expect(await service.sync()).toMatchObject({ imported: 1 });
    expect(entries.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          provider: "paystack",
          source: "amsol-pay",
          channel: "card",
          refundedAmount: expect.anything(),
        }),
      }),
    );
    expect(request).toHaveBeenCalledWith("changes/", "GET", undefined, "amsol-pay");
  });

  it("keeps syncing other gateways when one fails, then reports the failure", async () => {
    configured.add("amsol-pay");
    request.mockImplementation(async (_path, method, _body, source) => {
      if (source === "water-paybill") throw new Error("Water gateway down");
      return method === "POST" ? {} : { changes: [] };
    });
    await expect(service.sync()).rejects.toThrow("Water gateway down");
    expect(request).toHaveBeenCalledWith("changes/", "GET", undefined, "amsol-pay");
  });

  it("allows retry after acknowledgment delivery fails", async () => {
    request.mockImplementation(async (_path, method) => {
      if (method === "POST") throw new Error("Gateway timeout");
      return batch();
    });
    await expect(service.sync()).rejects.toThrow("Gateway timeout");
    expect(entries.upsert).toHaveBeenCalledTimes(1);
    expect(state.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastError: expect.any(String) }),
      }),
    );
  });

  it("does not run a second worker while another holds the lease", async () => {
    state.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await service.sync()).toMatchObject({
      imported: 0,
      sources: { "water-paybill": { busy: true, imported: 0 } },
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("reports a reply in the wrong shape as an unreachable gateway, not a server error", async () => {
    request.mockResolvedValue({ results: [] });
    await expect(service.sync()).rejects.toMatchObject({ status: 502 });
    expect(request.mock.calls.some((call) => call[1] === "POST")).toBe(false);
  });
});

describe("Payment gateway replies", () => {
  const gateway = new PaymentGatewayService(
    new ConfigService({
      AMSOL_PAY_URL: "https://pay.example.com/api/v1",
      AMSOL_PAY_BRIDGE_KEY: "k".repeat(48),
    }),
  );

  it("treats a web page served at the gateway address as an unexpected reply", async () => {
    jest.spyOn(global, "fetch").mockResolvedValueOnce(
      new Response("<!doctype html><html></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    await expect(gateway.request("changes/", "GET", undefined, "amsol-pay")).rejects.toMatchObject({
      status: 502,
    });
  });
});
