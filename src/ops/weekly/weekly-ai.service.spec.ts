import { describe, expect, it, jest } from "@jest/globals";
import type { PrismaService } from "../../prisma/prisma.service";
import type { AiService } from "../../ai/ai.service";
import type { Viewer } from "../ops.schemas";
import type { WeeklyClock } from "./weekly-clock";
import { WEEKLY_AI_DAILY_LIMIT, WeeklyAiService } from "./weekly-ai.service";

jest.mock("sanitize-html", () => {
  const { createRequire } = process.getBuiltinModule("module");
  return createRequire(__filename)("sanitize-html");
});

const viewer = { id: "staff-1", userId: "user-1", role: "staff" } as Viewer;

function fixture(used = 0, reply = '{"text":"Clear summary"}', enabled = true) {
  const taskQueries: unknown[] = [];
  const reportQueries: unknown[] = [];
  const leaveQueries: unknown[] = [];
  const create = jest.fn(async () => ({}));
  const complete = jest.fn(async () => ({ text: reply, provider: "openai" }));
  const db = {
    auditLog: { count: async () => used, create },
    opsWeeklySettings: { findUnique: async () => ({ settings: { enabled } }) },
    opsTask: {
      findMany: async (query: unknown) => {
        taskQueries.push(query);
        return [];
      },
    },
    opsWeeklyReport: {
      findMany: async (query: unknown) => {
        reportQueries.push(query);
        return [];
      },
    },
    opsLeave: {
      findMany: async (query: unknown) => {
        leaveQueries.push(query);
        return [];
      },
    },
    opsStaff: { findMany: async () => [{ id: "staff-1", name: "Staff One", dept: "hr" }] },
    opsDepartment: { findMany: async () => [{ id: "hr", name: "HR" }] },
  } as unknown as PrismaService;
  const ai = { isConfigured: () => true, complete } as unknown as AiService;
  const clock = { now: () => new Date("2026-11-30T09:00:00Z") } as WeeklyClock;
  return {
    service: new WeeklyAiService(db, ai, clock),
    taskQueries,
    reportQueries,
    leaveQueries,
    create,
    complete,
  };
}

describe("Weekly AI assistant", () => {
  it("reads only the signed-in person's own tasks, reports and leave", async () => {
    const state = fixture();
    await state.service.assist(viewer, {
      job: "suggest",
      field: "summary",
      week: "2026-11-30",
      phase: "report",
      text: "",
    });
    await state.service.assist(viewer, {
      job: "suggest_monthly",
      field: "progress",
      month: "2026-11",
      text: "",
    });
    const owners = [
      ...state.taskQueries.map(
        (query) => (query as { where: { assignee: string } }).where.assignee,
      ),
      ...[...state.reportQueries, ...state.leaveQueries].map(
        (query) => (query as { where: { staffId: string } }).where.staffId,
      ),
    ];
    expect(owners.length).toBeGreaterThan(0);
    expect(new Set(owners)).toEqual(new Set(["staff-1"]));
  });

  it("rejects requests that try to name another staff member", async () => {
    const state = fixture();
    await expect(
      state.service.assist(viewer, {
        job: "suggest",
        field: "summary",
        week: "2026-11-30",
        phase: "report",
        text: "",
        staffId: "staff-2",
      }),
    ).rejects.toThrow();
    expect(state.complete).not.toHaveBeenCalled();
  });

  it("stops at the daily limit before calling the AI provider", async () => {
    const state = fixture(WEEKLY_AI_DAILY_LIMIT);
    await expect(
      state.service.assist(viewer, { job: "rephrase", field: "blockers", text: "server slow" }),
    ).rejects.toThrow("AI requests for today");
    expect(state.complete).not.toHaveBeenCalled();
    expect(state.create).not.toHaveBeenCalled();
  });

  it("organises free text into tasks with deliverables", async () => {
    const state = fixture(
      0,
      '{"tasks":[{"title":"Finish AIMS reporting","priority":"High","deliverables":["Fix plan status","Test reports"]}]}',
    );
    const result = await state.service.assist(viewer, {
      job: "organize_plan",
      week: "2026-11-30",
      text: "finish aims reporting fixes and test",
    });
    expect(result).toMatchObject({
      tasks: [
        { title: "Finish AIMS reporting", deliverables: ["Fix plan status", "Test reports"] },
      ],
      remaining: WEEKLY_AI_DAILY_LIMIT,
    });
    expect(state.create).toHaveBeenCalledTimes(1);
  });

  it("stays off until the system administrator enables it", async () => {
    const state = fixture(0, '{"text":"Clear summary"}', false);
    await expect(state.service.status(viewer)).resolves.toMatchObject({ configured: false });
    await expect(
      state.service.assist(viewer, { job: "rephrase", field: "blockers", text: "server slow" }),
    ).rejects.toThrow("not switched on");
    expect(state.complete).not.toHaveBeenCalled();
  });

  it("lets only the system administrator change the AI setting", async () => {
    const state = fixture();
    await expect(state.service.saveSettings(viewer, { enabled: true })).rejects.toThrow(
      "System administrator",
    );
  });

  it("keeps team summaries and questions for the CEO", async () => {
    const state = fixture();
    await expect(
      state.service.assist(viewer, { job: "ceo_summary", from: "2026-11-23", to: "2026-11-29" }),
    ).rejects.toThrow("available to the CEO");
    expect(state.complete).not.toHaveBeenCalled();
  });

  it("answers CEO questions from submitted records only", async () => {
    const state = fixture();
    const ceo = { ...viewer, id: "ceo-1", role: "ceo" } as Viewer;
    await expect(
      state.service.assist(ceo, {
        job: "ceo_ask",
        from: "2026-11-23",
        to: "2026-11-29",
        question: "Who is blocked this week?",
      }),
    ).resolves.toMatchObject({ text: "Clear summary" });
    expect(state.reportQueries).toEqual([
      expect.objectContaining({
        where: expect.objectContaining({ submittedAt: { not: null } }),
      }),
    ]);
    const prompt = (state.complete.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt;
    expect(prompt).toContain("Staff with no submitted plan or report in this period: Staff One");
  });

  it("explains a provider failure as busy and does not count it", async () => {
    const state = fixture();
    state.complete.mockRejectedValueOnce(new Error("insufficient_quota"));
    await expect(
      state.service.assist(viewer, { job: "rephrase", field: "blockers", text: "server slow" }),
    ).rejects.toThrow("AI is currently busy. Kindly try again later.");
    expect(state.create).not.toHaveBeenCalled();
  });

  it("is not available to system administrators", async () => {
    const state = fixture();
    await expect(
      state.service.status({ ...viewer, role: "system_admin" } as Viewer),
    ).rejects.toThrow("own reporting account");
  });
});
