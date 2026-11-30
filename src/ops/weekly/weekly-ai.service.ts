import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../../prisma/prisma.service";
import { AiService } from "../../ai/ai.service";
import { stripHtml } from "../../common/sanitize";
import { auditActor } from "../ops-session";
import { assertSystemAdmin } from "../ops.policy";
import { parse, type Viewer } from "../ops.schemas";
import { checklistSummary } from "../task-content";
import { WeeklyClock } from "./weekly-clock";
import { addDays, nairobiDate, weekOf } from "./weekly-calendar";
import { liveItems, loadLiveTasks } from "./weekly-live";
import { weeklySubmissionSchema } from "./weekly.schemas";

export const WEEKLY_AI_DAILY_LIMIT = 30;
const week = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = z.string().trim().max(5000);
const requestSchema = z.discriminatedUnion("job", [
  z.object({ job: z.literal("organize_plan"), week, text: text.min(3) }).strict(),
  z
    .object({ job: z.literal("deliverables"), title: z.string().trim().min(1).max(200), text })
    .strict(),
  z
    .object({
      job: z.literal("rephrase"),
      field: z.enum(["summary", "blockers", "nextWeek", "note", "progress", "next"]),
      text: text.min(3),
    })
    .strict(),
  z
    .object({
      job: z.literal("suggest"),
      field: z.enum(["summary", "blockers", "nextWeek", "note"]),
      week,
      phase: z.enum(["plan", "report"]),
      text,
    })
    .strict(),
  z
    .object({
      job: z.literal("suggest_monthly"),
      field: z.enum(["progress", "blockers", "next"]),
      month: z.string().regex(/^\d{4}-\d{2}$/),
      text,
    })
    .strict(),
  z
    .object({
      job: z.literal("check"),
      week,
      phase: z.enum(["plan", "report"]),
      submission: z.unknown(),
    })
    .strict(),
  z
    .object({
      job: z.literal("ceo_summary"),
      from: week,
      to: week,
      department: z.string().max(36).optional(),
      staff: z.string().uuid().optional(),
    })
    .strict(),
  z
    .object({
      job: z.literal("ceo_ask"),
      from: week,
      to: week,
      department: z.string().max(36).optional(),
      staff: z.string().uuid().optional(),
      question: z.string().trim().min(3).max(1000),
    })
    .strict(),
]);
type AssistRequest = z.infer<typeof requestSchema>;

const fieldNames: Record<string, string> = {
  summary: "weekly objective or executive summary",
  blockers: "challenges and blockers",
  nextWeek: "next week's priorities",
  note: "additional notes",
  progress: "progress and results",
  next: "next steps",
};
const planSchema = z.object({
  tasks: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        priority: z.enum(["Urgent", "High", "Medium", "Low"]).catch("Medium"),
        deliverables: z.array(z.string().trim().min(1).max(200)).max(10).catch([]),
      }),
    )
    .max(15),
});
const listSchema = z.object({ items: z.array(z.string().trim().min(1).max(300)).max(15) });
const textSchema = z.object({ text: z.string().trim().max(5000) });
const draftSchema = z.object({
  summary: z.string().max(5000).catch(""),
  blockers: z.string().max(5000).optional().catch(undefined),
  items: z
    .array(
      z.object({
        title: z.string().max(500).catch(""),
        status: z.string().max(30).catch("planned"),
        priority: z.string().max(20).optional().catch(undefined),
        due: z.string().max(10).optional().catch(undefined),
        detail: z.string().max(20000).catch(""),
        outcome: z.string().max(10000).optional().catch(undefined),
      }),
    )
    .max(100)
    .catch([]),
});
const rules =
  "Use only the information provided. Never invent tasks, numbers, names or results. " +
  "Write in clear, professional British English. Use plain text without markdown, emojis or em dashes.";

@Injectable()
export class WeeklyAiService {
  constructor(
    private readonly db: PrismaService,
    private readonly ai: AiService,
    private readonly clock: WeeklyClock,
  ) {}

  async settings(viewer: Viewer) {
    assertSystemAdmin(viewer);
    return { enabled: await this.enabled(), configured: this.ai.isConfigured() };
  }

  async saveSettings(viewer: Viewer, value: unknown) {
    assertSystemAdmin(viewer);
    const { enabled } = parse(z.object({ enabled: z.boolean() }).strict(), value);
    await this.db.$transaction([
      this.db.opsWeeklySettings.upsert({
        where: { id: "ai" },
        create: { id: "ai", settings: { enabled } },
        update: { settings: { enabled }, version: { increment: 1 } },
      }),
      this.db.auditLog.create({
        data: {
          ...auditActor(viewer),
          action: "ops.ai.settings_updated",
          entityType: "ops-ai",
          entityId: "settings",
          newValue: { enabled },
        },
      }),
    ]);
    return { enabled, configured: this.ai.isConfigured() };
  }

  async status(viewer: Viewer) {
    this.assertReporter(viewer);
    const used = await this.used(viewer);
    return {
      configured: this.ai.isConfigured() && (await this.enabled()),
      limit: WEEKLY_AI_DAILY_LIMIT,
      remaining: Math.max(0, WEEKLY_AI_DAILY_LIMIT - used),
    };
  }

  async assist(viewer: Viewer, value: unknown) {
    this.assertReporter(viewer);
    const dto = parse(
      requestSchema,
      Object.fromEntries(
        Object.entries((value ?? {}) as Record<string, unknown>).filter(
          ([, entry]) => entry !== undefined,
        ),
      ),
    );
    if (!this.ai.isConfigured() || !(await this.enabled()))
      throw new ServiceUnavailableException("AI help is not switched on yet.");
    if ((await this.used(viewer)) >= WEEKLY_AI_DAILY_LIMIT)
      throw new HttpException(
        `You have used all ${WEEKLY_AI_DAILY_LIMIT} AI requests for today. Try again tomorrow.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const result = await this.run(viewer, dto);
    await this.db.auditLog.create({
      data: {
        ...auditActor(viewer),
        action: "ops.ai.weekly_assist",
        entityType: "ops-ai",
        entityId: viewer.id,
        newValue: { job: dto.job },
      },
    });
    return { ...result, remaining: Math.max(0, WEEKLY_AI_DAILY_LIMIT - (await this.used(viewer))) };
  }

  private async run(viewer: Viewer, dto: AssistRequest) {
    if ((dto.job === "ceo_summary" || dto.job === "ceo_ask") && viewer.role !== "ceo")
      throw new ForbiddenException("Team summaries are available to the CEO.");
    switch (dto.job) {
      case "ceo_summary": {
        const context = await this.teamContext(dto);
        const data = await this.json(
          textSchema,
          "You brief the CEO on their team's submitted weekly plans and reports. Write a concise " +
            "summary with these short sections, each starting with a heading line ending in a colon: " +
            "Overview, Highlights, Challenges and blockers, At risk, Not submitted. Use lines starting " +
            'with "- " for points and name the staff member for each point. Keep it under 300 words. ' +
            'Return JSON: {"text":string}. ' +
            rules,
          `Period ${dto.from} to ${dto.to}.\n\n${context}`,
        );
        return { text: data.text };
      }
      case "ceo_ask": {
        const context = await this.teamContext(dto);
        const data = await this.json(
          textSchema,
          "You answer the CEO's question about their team using only the submitted weekly plans " +
            "and reports below. Name the staff members and weeks you rely on. If the records do not " +
            'answer the question, say so plainly. Use "- " lines for lists. Return JSON: {"text":string}. ' +
            rules,
          `Period ${dto.from} to ${dto.to}.\n\n${context}\n\nQuestion: ${dto.question}`,
        );
        return { text: data.text };
      }
      case "organize_plan": {
        const context = await this.weekContext(viewer.id, dto.week);
        const data = await this.json(
          planSchema,
          "You turn a staff member's description of their week into a clear weekly plan. " +
            "Group related work into tasks with short action titles, and give each task two to six " +
            "concrete deliverables that can be ticked off. Do not repeat a task that is already in " +
            'their plan. Return JSON: {"tasks":[{"title":string,"priority":"Urgent"|"High"|"Medium"|"Low","deliverables":string[]}]}. ' +
            rules,
          `Week starting ${dto.week}.\nTasks already in their plan:\n${context.tasks || "None"}\n\nWhat they want to do this week:\n${dto.text}`,
        );
        return { tasks: data.tasks };
      }
      case "deliverables": {
        const data = await this.json(
          listSchema,
          "You break one work task into two to six concrete, checkable deliverables, each a short " +
            'phrase that starts with a verb. Return JSON: {"items":string[]}. ' +
            rules,
          `Task: ${dto.title}\nCurrent description:\n${stripHtml(dto.text) || "None"}`,
        );
        return { items: data.items };
      }
      case "rephrase": {
        const data = await this.json(
          textSchema,
          `You rewrite a staff member's ${fieldNames[dto.field]} so it is clear, specific and ` +
            "professional, keeping every fact and the same meaning. Keep it about the same length. " +
            'Return JSON: {"text":string}. ' +
            rules,
          dto.text,
        );
        return { text: data.text };
      }
      case "suggest": {
        const context = await this.weekContext(viewer.id, dto.week);
        const data = await this.json(
          textSchema,
          `You draft the ${fieldNames[dto.field]} section of a staff member's weekly ` +
            `${dto.phase} using only their own tasks and records below. Keep it short: two to five ` +
            'sentences or short lines. Return JSON: {"text":string}. ' +
            rules,
          `Week starting ${dto.week}.\nTheir tasks:\n${context.tasks || "None"}\n\nTheir saved notes:\n${context.notes || "None"}\n\nWhat they have written so far:\n${dto.text || "Nothing yet"}`,
        );
        return { text: data.text };
      }
      case "suggest_monthly": {
        const context = await this.monthContext(viewer.id, dto.month);
        const data = await this.json(
          textSchema,
          `You draft the ${fieldNames[dto.field]} section of a staff member's monthly report ` +
            "using only their own weekly reports and tasks below. Summarise themes and results " +
            'rather than listing every task. Keep it under 150 words. Return JSON: {"text":string}. ' +
            rules,
          `Month ${dto.month}.\nTheir weekly records:\n${context.weeks || "None"}\n\nTheir tasks this month:\n${context.tasks || "None"}\n\nWhat they have written so far:\n${dto.text || "Nothing yet"}`,
        );
        return { text: data.text };
      }
      case "check": {
        const draft = draftSchema.safeParse(dto.submission);
        if (!draft.success) throw new BadRequestException("Save your changes and try again.");
        const context = await this.weekContext(viewer.id, dto.week);
        const items = draft.data.items
          .map(
            (item) =>
              `- ${item.title} | status ${item.status} | priority ${item.priority ?? "Medium"} | due ${item.due ?? "not set"} | deliverables: ${checklistSummary(item.detail) || "none"}${item.outcome ? ` | outcome: ${stripHtml(item.outcome).slice(0, 300)}` : ""}`,
          )
          .join("\n");
        const data = await this.json(
          listSchema,
          `You review a staff member's weekly ${dto.phase} before they submit it to the CEO. ` +
            "List up to six specific, practical issues worth fixing, such as vague task titles, " +
            "tasks without clear deliverables, blocked work with no explanation, missing outcomes, " +
            "unrealistic workload for the days available, or a missing summary. If it is ready, " +
            'return an empty list. Return JSON: {"items":string[]}. ' +
            rules,
          `Week starting ${dto.week}.\nLeave this week: ${context.leave || "none"}\nSummary: ${stripHtml(draft.data.summary) || "empty"}\nChallenges: ${stripHtml(draft.data.blockers ?? "") || "empty"}\nTasks:\n${items || "None"}`,
        );
        return { items: data.items };
      }
    }
  }

  private async teamContext(filter: {
    from: string;
    to: string;
    department?: string | undefined;
    staff?: string | undefined;
  }) {
    const span =
      new Date(`${filter.to}T12:00:00Z`).getTime() - new Date(`${filter.from}T12:00:00Z`).getTime();
    if (span < 0 || span > 92 * 86400000)
      throw new BadRequestException("Choose a period of up to three months.");
    const [people, departments] = await Promise.all([
      this.db.opsStaff.findMany({
        where: {
          role: "staff",
          active: true,
          ...(filter.department ? { dept: filter.department } : {}),
          ...(filter.staff ? { id: filter.staff } : {}),
        },
        select: { id: true, name: true, dept: true },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      }),
      this.db.opsDepartment.findMany({ select: { id: true, name: true } }),
    ]);
    const records = await this.db.opsWeeklyReport.findMany({
      where: {
        staffId: { in: people.map((person) => person.id) },
        submittedAt: { not: null },
        weekStart: { gte: weekOf(filter.from), lte: filter.to },
      },
      orderBy: [{ weekStart: "asc" }, { phase: "asc" }],
    });
    const live = await loadLiveTasks(this.db, records);
    const lines = records.map((row) => {
      const person = people.find((entry) => entry.id === row.staffId);
      const dept = departments.find((entry) => entry.id === person?.dept)?.name ?? "No department";
      const saved = weeklySubmissionSchema.safeParse(row.submission);
      if (!saved.success) return "";
      const phase = row.phase === "plan" ? "plan" : "report";
      const items = liveItems(saved.data.items, phase, row.staffId, live);
      return [
        `${person?.name ?? "Staff member"} (${dept}) | week of ${row.weekStart} | ${phase}${row.reviewedAt ? " | reviewed" : ""}`,
        saved.data.summary && `Summary: ${stripHtml(saved.data.summary).slice(0, 600)}`,
        saved.data.blockers && `Challenges: ${stripHtml(saved.data.blockers).slice(0, 400)}`,
        saved.data.nextWeek && `Next priorities: ${stripHtml(saved.data.nextWeek).slice(0, 300)}`,
        ...items.map(
          (item) =>
            `- ${item.title} | ${item.status} | ${item.priority ?? "Medium"}${checklistSummary(item.detail) ? ` | deliverables: ${checklistSummary(item.detail)}` : ""}${item.outcome ? ` | outcome: ${stripHtml(item.outcome).slice(0, 200)}` : ""}`,
        ),
      ]
        .filter(Boolean)
        .join("\n");
    });
    const silent = people
      .filter((person) => !records.some((row) => row.staffId === person.id))
      .map((person) => person.name);
    return [
      `Submitted records:\n${lines.filter(Boolean).join("\n\n") || "None"}`.slice(0, 24000),
      `Staff with no submitted plan or report in this period: ${silent.join(", ") || "none"}`,
    ].join("\n\n");
  }

  private async weekContext(staffId: string, start: string) {
    const end = addDays(start, 6);
    const [tasks, records, leave] = await Promise.all([
      this.db.opsTask.findMany({
        where: {
          assignee: staffId,
          OR: [{ weekStart: start }, { weekStart: null, due: { gte: start, lte: end } }],
        },
        select: { title: true, status: true, priority: true, due: true, description: true },
        orderBy: [{ due: "asc" }, { id: "asc" }],
        take: 60,
      }),
      this.db.opsWeeklyReport.findMany({
        where: { staffId, weekStart: { in: [start, addDays(start, -7)] } },
        select: { weekStart: true, phase: true, submission: true },
      }),
      this.db.opsLeave.findMany({
        where: { staffId, start: { lte: end }, end: { gte: start } },
        select: { start: true, end: true },
      }),
    ]);
    return {
      tasks: tasks.map((task) => this.taskLine(task)).join("\n"),
      notes: records
        .map((row) => {
          const saved = weeklySubmissionSchema.safeParse(row.submission);
          if (!saved.success) return "";
          const label = `${row.weekStart === start ? "This week" : "Last week"} ${row.phase}`;
          return [
            saved.data.summary && `${label} summary: ${stripHtml(saved.data.summary)}`,
            saved.data.blockers && `${label} challenges: ${stripHtml(saved.data.blockers)}`,
            saved.data.nextWeek && `${label} next priorities: ${stripHtml(saved.data.nextWeek)}`,
          ]
            .filter(Boolean)
            .join("\n");
        })
        .filter(Boolean)
        .join("\n"),
      leave: leave.map((row) => `${row.start} to ${row.end}`).join(", "),
    };
  }

  private async monthContext(staffId: string, month: string) {
    const first = `${month}-01`;
    const last = `${month}-31`;
    const [records, tasks] = await Promise.all([
      this.db.opsWeeklyReport.findMany({
        where: { staffId, weekStart: { gte: addDays(first, -6), lte: last } },
        select: { weekStart: true, phase: true, submission: true },
        orderBy: [{ weekStart: "asc" }, { phase: "asc" }],
      }),
      this.db.opsTask.findMany({
        where: {
          assignee: staffId,
          OR: [{ due: { gte: first, lte: last } }, { weekStart: { gte: first, lte: last } }],
        },
        select: { title: true, status: true, priority: true, due: true, description: true },
        orderBy: [{ due: "asc" }, { id: "asc" }],
        take: 80,
      }),
    ]);
    return {
      weeks: records
        .map((row) => {
          const saved = weeklySubmissionSchema.safeParse(row.submission);
          if (!saved.success) return "";
          return [
            `Week of ${row.weekStart} ${row.phase}:`,
            saved.data.summary && `Summary: ${stripHtml(saved.data.summary)}`,
            saved.data.blockers && `Challenges: ${stripHtml(saved.data.blockers)}`,
            saved.data.nextWeek && `Next priorities: ${stripHtml(saved.data.nextWeek)}`,
            ...saved.data.items.map(
              (item) =>
                `- ${item.title} (${item.status})${item.outcome ? `: ${stripHtml(item.outcome).slice(0, 200)}` : ""}`,
            ),
          ]
            .filter(Boolean)
            .join("\n");
        })
        .filter(Boolean)
        .join("\n\n")
        .slice(0, 12000),
      tasks: tasks.map((task) => this.taskLine(task)).join("\n"),
    };
  }

  private taskLine(task: {
    title: string;
    status: string;
    priority: string;
    due: string;
    description: string | null;
  }) {
    const deliverables = checklistSummary(task.description ?? "");
    return `- ${task.title} | ${task.status} | ${task.priority} | due ${task.due}${deliverables ? ` | deliverables: ${deliverables}` : ""}`;
  }

  private async json<T>(schema: z.ZodType<T>, system: string, prompt: string): Promise<T> {
    let reply: Awaited<ReturnType<AiService["complete"]>>;
    try {
      reply = await this.ai.complete({ system, prompt, jsonMode: true, maxOutputTokens: 1200 });
    } catch {
      throw new ServiceUnavailableException("AI is currently busy. Kindly try again later.");
    }
    const raw = reply.text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "");
    try {
      return schema.parse(JSON.parse(raw));
    } catch {
      throw new ServiceUnavailableException("AI could not prepare a suggestion. Try again.");
    }
  }

  private async enabled() {
    const row = await this.db.opsWeeklySettings.findUnique({ where: { id: "ai" } });
    const settings = row?.settings as { enabled?: unknown } | undefined;
    return settings?.enabled === true;
  }

  private used(viewer: Viewer) {
    const today = nairobiDate(this.clock.now());
    return this.db.auditLog.count({
      where: {
        entityType: "ops-ai",
        entityId: viewer.id,
        action: "ops.ai.weekly_assist",
        createdAt: { gte: new Date(`${today}T00:00:00+03:00`) },
      },
    });
  }

  private assertReporter(viewer: Viewer) {
    if (viewer.role !== "staff" && viewer.role !== "ceo")
      throw new ForbiddenException("AI help is available on your own reporting account.");
  }
}
