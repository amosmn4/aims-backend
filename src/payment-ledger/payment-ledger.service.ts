import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthenticatedUser } from "../auth/types/authenticated-user";
import { PrismaService } from "../prisma/prisma.service";
import { PaymentLedgerAccessService } from "./payment-ledger-access.service";
import {
  PAYMENT_SOURCE_IDS,
  PAYMENT_SOURCES,
  PaymentGatewayService,
  paymentSource,
  type PaymentSource,
} from "./payment-gateway.service";

const filterSchema = z
  .object({
    q: z.string().max(255).optional(),
    system: z.string().max(100).optional(),
    paybill: z.string().max(32).optional(),
    destination: z.enum(["water", "external", "unallocated"]).optional(),
    source: z.enum(["water-paybill", "amsol-pay"]).optional(),
    provider: z.enum(["mpesa", "paystack", "manual"]).optional(),
    channel: z.enum(["c2b", "stk", "b2c", "manual", "card"]).optional(),
    status: z.enum(["unallocated", "pending", "succeeded", "failed"]).optional(),
    paymentStatus: z.enum(["pending", "succeeded", "failed", "refunded"]).optional(),
    direction: z.enum(["in", "out"]).optional(),
    review: z.enum(["true", "false"]).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    page: z.coerce.number().int().min(1).max(1000000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()
  .refine(
    (f) => !f.from || !f.to || f.from <= f.to,
    "The end date must be on or after the start date.",
  );
const rowSelect = {
  id: true,
  receipt: true,
  provider: true,
  source: true,
  paybill: true,
  reference: true,
  amount: true,
  refundedAmount: true,
  currency: true,
  direction: true,
  channel: true,
  paymentStatus: true,
  processingStatus: true,
  destination: true,
  systemName: true,
  applicationCode: true,
  payerName: true,
  requiresReview: true,
  transactionAt: true,
  receivedAt: true,
  syncedAt: true,
} as const;

export function ledgerFilters(query: Record<string, unknown>) {
  const parsed = filterSchema.safeParse(
    Object.fromEntries(Object.entries(query).filter(([, value]) => value !== "")),
  );
  if (!parsed.success)
    throw new BadRequestException(parsed.error.issues.map((i) => i.message).join("; "));
  const f = parsed.data;
  const where: Prisma.PaymentLedgerEntryWhereInput = {};
  if (f.q)
    where.OR = ["receipt", "reference", "payerName", "payerPhone", "systemName"].map((key) => ({
      [key]: { contains: f.q },
    }));
  for (const [key, value] of Object.entries({
    systemName: f.system,
    paybill: f.paybill,
    destination: f.destination,
    source: f.source,
    provider: f.provider,
    channel: f.channel,
    processingStatus: f.status,
    paymentStatus: f.paymentStatus,
    direction: f.direction,
  }))
    if (value) Object.assign(where, { [key]: value });
  if (f.review) where.requiresReview = f.review === "true";
  if (f.from || f.to)
    where.receivedAt = {
      ...(f.from && { gte: new Date(`${f.from}T00:00:00+03:00`) }),
      ...(f.to && {
        lt: new Date(new Date(`${f.to}T00:00:00+03:00`).getTime() + 86400000),
      }),
    };
  return { where, page: f.page, pageSize: f.pageSize };
}

function csvCell(value: unknown) {
  let text =
    value instanceof Date
      ? value.toISOString()
      : value === null || value === undefined
        ? ""
        : String(value);
  if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

@Injectable()
export class PaymentLedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: PaymentLedgerAccessService,
    private readonly gateway: PaymentGatewayService,
  ) {}

  async list(user: AuthenticatedUser, query: Record<string, unknown>) {
    await this.access.assert(user);
    const { where, page, pageSize } = ledgerFilters(query);
    const [data, total] = await Promise.all([
      this.prisma.paymentLedgerEntry.findMany({
        where,
        select: rowSelect,
        orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.paymentLedgerEntry.count({ where }),
    ]);
    return { data, total, page, pageSize };
  }

  async summary(user: AuthenticatedUser, query: Record<string, unknown>) {
    await this.access.assert(user);
    const { where } = ledgerFilters(query);
    const [
      count,
      unallocated,
      requiresReview,
      failedProcessing,
      totals,
      systems,
      systemNames,
      providers,
    ] = await Promise.all([
      this.prisma.paymentLedgerEntry.count({ where }),
      this.prisma.paymentLedgerEntry.count({
        where: { AND: [where, { destination: "unallocated" }] },
      }),
      this.prisma.paymentLedgerEntry.count({
        where: { AND: [where, { requiresReview: true }] },
      }),
      this.prisma.paymentLedgerEntry.count({
        where: { AND: [where, { processingStatus: "failed" }] },
      }),
      this.prisma.paymentLedgerEntry.groupBy({
        by: ["currency", "direction"],
        where: {
          AND: [where, { paymentStatus: "succeeded", amount: { not: null } }],
        },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.paymentLedgerEntry.groupBy({
        by: ["systemName", "currency", "direction", "paymentStatus"],
        where,
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.paymentLedgerEntry.findMany({
        distinct: ["systemName"],
        select: { systemName: true },
        orderBy: { systemName: "asc" },
      }),
      this.prisma.paymentLedgerEntry.groupBy({
        by: ["provider", "currency", "direction"],
        where: {
          AND: [where, { paymentStatus: { in: ["succeeded", "refunded"] }, amount: { not: null } }],
        },
        _sum: { amount: true, refundedAmount: true },
        _count: true,
      }),
    ]);
    return {
      count,
      unallocated,
      requiresReview,
      failedProcessing,
      totals,
      systems,
      providers,
      systemNames: systemNames.map((s) => s.systemName),
    };
  }

  async detail(user: AuthenticatedUser, id: string) {
    await this.access.assert(user);
    const row = await this.prisma.paymentLedgerEntry.findUniqueOrThrow({
      where: { id },
      select: { snapshot: true, syncedAt: true, source: true },
    });
    return {
      ...(row.snapshot as Prisma.JsonObject),
      syncedAt: row.syncedAt,
      ledgerSource: row.source,
    };
  }

  async csv(user: AuthenticatedUser, query: Record<string, unknown>) {
    await this.access.assert(user);
    const { where } = ledgerFilters(query);
    const fields = [
      "receipt",
      "provider",
      "source",
      "paybill",
      "reference",
      "amount",
      "refundedAmount",
      "currency",
      "direction",
      "channel",
      "paymentStatus",
      "processingStatus",
      "destination",
      "systemName",
      "payerName",
      "payerPhone",
      "transactionAt",
      "receivedAt",
      "requiresReview",
      "syncedAt",
    ] as const;
    const lines = [fields.map(csvCell).join(",")];
    let cursor: string | undefined;
    while (true) {
      const rows = await this.prisma.paymentLedgerEntry.findMany({
        where,
        orderBy: { id: "asc" },
        take: 500,
        ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      });
      for (const row of rows) lines.push(fields.map((field) => csvCell(row[field])).join(","));
      if (rows.length < 500) break;
      cursor = rows[rows.length - 1].id;
    }
    return "\uFEFF" + lines.join("\r\n");
  }

  async bridge(
    user: AuthenticatedUser,
    path: string,
    method = "GET",
    data?: Record<string, unknown>,
    source: PaymentSource = "water-paybill",
  ) {
    await this.access.assert(user, "write");
    if (method === "GET") return this.gateway.request(path, "GET", undefined, source);
    const actor = { id: user.id, email: user.email };
    const audit = await this.prisma.auditLog.create({
      data: {
        userId: user.id,
        action: "payment_ledger_action_requested",
        entityType: "payment-ledger",
        metadata: { path, method, source },
      },
    });
    const result = await this.gateway.request(path, method, { data, actor }, source);
    await this.prisma.auditLog.update({
      where: { id: audit.id },
      data: { action: "payment_ledger_action_completed" },
    });
    return result;
  }

  async entryAction(
    user: AuthenticatedUser,
    id: string,
    action: string,
    data: Record<string, unknown>,
  ) {
    await this.access.assert(user, "write");
    const entry = await this.prisma.paymentLedgerEntry.findUnique({
      where: { id },
      select: { source: true },
    });
    if (!entry) throw new NotFoundException("Payment not found.");
    const source = paymentSource(entry.source);
    if (!(PAYMENT_SOURCES[source].actions as readonly string[]).includes(action))
      throw new BadRequestException("Unsupported payment action");
    return this.bridge(user, `events/${id}/${action}/`, "POST", data, source);
  }

  async applications(user: AuthenticatedUser) {
    await this.access.assert(user, "write");
    const sources = PAYMENT_SOURCE_IDS.filter((source) => this.gateway.isConfigured(source));
    const results = await Promise.allSettled(
      sources.map((source) =>
        this.bridge(user, "applications/", "GET", undefined, source).then((rows) =>
          (rows as Record<string, unknown>[]).map((row) => ({
            ...row,
            source,
            gateway: PAYMENT_SOURCES[source].label,
          })),
        ),
      ),
    );
    return {
      data: results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])),
      unavailable: sources
        .filter((_, index) => results[index]?.status === "rejected")
        .map((source) => PAYMENT_SOURCES[source].label),
      sources: sources.map((source) => ({ source, label: PAYMENT_SOURCES[source].label })),
    };
  }

  createApplication(user: AuthenticatedUser, body: Record<string, unknown>) {
    const source = paymentSource(body["source"]);
    const { source: _source, ...data } = body;
    if (source === "amsol-pay") delete data["paybill"];
    return this.bridge(user, "applications/", "POST", data, source);
  }

  editApplication(
    user: AuthenticatedUser,
    id: string,
    sourceValue: unknown,
    body: Record<string, unknown>,
  ) {
    const source = paymentSource(sourceValue);
    const { source: _source, paybill, ...data } = body;
    return this.bridge(
      user,
      `applications/${id}/`,
      "PATCH",
      source === "amsol-pay" ? data : { ...data, ...(paybill !== undefined && { paybill }) },
      source,
    );
  }

  rotateApplication(user: AuthenticatedUser, id: string, sourceValue: unknown) {
    return this.bridge(user, `applications/${id}/`, "POST", {}, paymentSource(sourceValue));
  }

  cards(user: AuthenticatedUser, query: Record<string, unknown>) {
    const params = new URLSearchParams();
    for (const key of ["search", "application"])
      if (typeof query[key] === "string" && query[key])
        params.set(key, String(query[key]).slice(0, 100));
    return this.bridge(user, `cards/?${params}`, "GET", undefined, "amsol-pay");
  }

  deactivateCard(user: AuthenticatedUser, id: string, data: Record<string, unknown>) {
    return this.bridge(user, `cards/${id}/deactivate/`, "POST", data, "amsol-pay");
  }
}
