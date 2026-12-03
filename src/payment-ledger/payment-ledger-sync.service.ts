import { BadGatewayException, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PrismaService } from "../prisma/prisma.service";
import {
  PAYMENT_SOURCE_IDS,
  PAYMENT_SOURCES,
  PaymentGatewayService,
  type PaymentSource,
} from "./payment-gateway.service";

const money = z.string().regex(/^\d{1,10}\.\d{2}$/);
const snapshotSchema = z
  .object({
    id: z.string().uuid(),
    receipt: z.string().max(64),
    provider: z.string().max(20).optional(),
    paybill: z.string().max(32),
    reference: z.string().max(64),
    amount: money.nullable(),
    refunded_amount: money.nullable().optional(),
    currency: z.string().length(3),
    direction: z.enum(["in", "out"]),
    channel: z.enum(["c2b", "stk", "b2c", "manual", "card"]),
    payment_status: z.enum(["succeeded", "pending", "failed", "refunded"]),
    status: z.enum(["unallocated", "pending", "succeeded", "failed"]),
    destination: z.enum(["water", "external", "unallocated"]),
    destination_name: z.string().max(100),
    application_code: z.string().nullable(),
    payer_name: z.string().max(255),
    payer_phone: z.string().max(64),
    requires_review: z.boolean(),
    transaction_at: z.string().datetime({ offset: true }).nullable(),
    received_at: z.string().datetime({ offset: true }),
  })
  .passthrough();
const changeSchema = z.object({
  sequence: z.string().regex(/^[1-9]\d*$/),
  event_id: z.string().uuid(),
  snapshot: snapshotSchema,
});
const batchSchema = z.object({ changes: z.array(z.unknown()).max(100) });
type Change = z.infer<typeof changeSchema>;

@Injectable()
export class PaymentLedgerSyncService {
  private readonly logger = new Logger(PaymentLedgerSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: PaymentGatewayService,
  ) {}

  async status() {
    const states = await this.prisma.paymentLedgerSync.findMany({
      where: { id: { in: PAYMENT_SOURCE_IDS } },
    });
    const sources = PAYMENT_SOURCE_IDS.map((source) => {
      const state = states.find((row) => row.id === source);
      return {
        source,
        label: PAYMENT_SOURCES[source].label,
        configured: this.gateway.isConfigured(source),
        lastSuccessAt: state?.lastSuccessAt ?? null,
        lastError: state?.lastError ?? null,
      };
    });
    const connected = sources.filter((s) => s.configured);
    const successes = connected
      .map((s) => s.lastSuccessAt)
      .filter((value): value is Date => !!value)
      .sort((a, b) => a.getTime() - b.getTime());
    return {
      configured: connected.length > 0,
      lastSuccessAt: successes.length === connected.length ? (successes[0] ?? null) : null,
      lastError: connected.find((s) => s.lastError)?.lastError ?? null,
      sources,
    };
  }

  @Interval(30000)
  async scheduledSync() {
    for (const source of PAYMENT_SOURCE_IDS) {
      if (!this.gateway.isConfigured(source)) continue;
      try {
        await this.syncSource(source);
      } catch {
        this.logger.warn(`${PAYMENT_SOURCES[source].label} synchronization failed; it will retry.`);
      }
    }
  }

  async sync() {
    const results: Record<string, unknown> = {};
    let imported = 0;
    let failure: unknown;
    for (const source of PAYMENT_SOURCE_IDS) {
      if (!this.gateway.isConfigured(source)) continue;
      try {
        const result = await this.syncSource(source);
        results[source] = result;
        imported += result.imported;
      } catch (error) {
        failure ??= error;
        results[source] = { error: true };
      }
    }
    if (failure) throw failure;
    return { configured: this.gateway.configured, imported, sources: results };
  }

  private snapshotData(change: Change, source: PaymentSource) {
    const s = change.snapshot;
    return {
      receipt: s.receipt,
      provider: s.provider ?? (s.channel === "manual" ? "manual" : "mpesa"),
      source,
      paybill: s.paybill,
      reference: s.reference,
      amount: s.amount === null ? null : new Prisma.Decimal(s.amount),
      refundedAmount: s.refunded_amount ? new Prisma.Decimal(s.refunded_amount) : null,
      currency: s.currency,
      direction: s.direction,
      channel: s.channel,
      paymentStatus: s.payment_status,
      processingStatus: s.status,
      destination: s.destination,
      systemName: s.destination_name,
      applicationCode: s.application_code,
      payerName: s.payer_name,
      payerPhone: s.payer_phone,
      requiresReview: s.requires_review,
      transactionAt: s.transaction_at ? new Date(s.transaction_at) : null,
      receivedAt: new Date(s.received_at),
      sourceSequence: BigInt(change.sequence),
      snapshot: s as Prisma.InputJsonObject,
      syncedAt: new Date(),
    };
  }

  async syncSource(source: PaymentSource) {
    if (!this.gateway.isConfigured(source)) return { configured: false, imported: 0 };
    await this.prisma.paymentLedgerSync.upsert({
      where: { id: source },
      create: { id: source },
      update: {},
    });
    const leaseToken = randomUUID();
    const lease = await this.prisma.paymentLedgerSync.updateMany({
      where: {
        id: source,
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
      },
      data: { leaseToken, leaseUntil: new Date(Date.now() + 120000) },
    });
    if (!lease.count) return { busy: true, imported: 0 };
    let imported = 0;
    const rejected = new Set<string>();
    try {
      for (let page = 0; page < 10; page++) {
        const reply = batchSchema.safeParse(
          await this.gateway.request("changes/", "GET", undefined, source),
        );
        if (!reply.success)
          throw new BadGatewayException(
            `The ${PAYMENT_SOURCES[source].label} gateway returned an unexpected reply.`,
          );
        const batch = reply.data;
        const valid: Change[] = [];
        for (const raw of batch.changes) {
          const parsed = changeSchema.safeParse(raw);
          if (parsed.success && parsed.data.snapshot.id === parsed.data.event_id)
            valid.push(parsed.data);
          else
            rejected.add(
              String((raw as { sequence?: unknown } | null)?.sequence ?? "unknown sequence"),
            );
        }
        if (!valid.length) break;
        await this.prisma.$transaction(
          async (tx) => {
            const renewed = await tx.paymentLedgerSync.updateMany({
              where: { id: source, leaseToken },
              data: { leaseUntil: new Date(Date.now() + 120000) },
            });
            if (!renewed.count) throw new Error("The payment ledger sync lease expired.");
            for (const change of valid) {
              const data = this.snapshotData(change, source);
              await tx.paymentLedgerEntry.upsert({
                where: { id: change.snapshot.id },
                create: { id: change.snapshot.id, ...data },
                update: data,
              });
            }
          },
          { timeout: 30000 },
        );
        await this.gateway.request(
          "changes/",
          "POST",
          { acknowledged: valid.map((c) => c.sequence) },
          source,
        );
        imported += valid.length;
      }
      await this.prisma.paymentLedgerSync.updateMany({
        where: { id: source, leaseToken },
        data: {
          lastSuccessAt: new Date(),
          lastError: rejected.size
            ? `${rejected.size} change(s) did not match the ledger format and are held at the gateway (sequence ${[...rejected].slice(0, 5).join(", ")}).`
            : null,
        },
      });
      if (rejected.size)
        this.logger.warn(`${PAYMENT_SOURCES[source].label}: ${rejected.size} change(s) rejected.`);
      return { configured: true, imported, rejected: rejected.size };
    } catch (error) {
      await this.prisma.paymentLedgerSync.updateMany({
        where: { id: source, leaseToken },
        data: {
          lastError:
            "Synchronization failed. Saved entries remain available; pending updates will retry.",
        },
      });
      throw error;
    } finally {
      await this.prisma.paymentLedgerSync.updateMany({
        where: { id: source, leaseToken },
        data: { leaseToken: null, leaseUntil: null },
      });
    }
  }
}
