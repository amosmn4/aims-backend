import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { PrismaService } from "../prisma/prisma.service";
import type { EmailService } from "../notifications/email/email.service";
import type { StorageService } from "../storage/storage.service";
import { ConfigService } from "@nestjs/config";
import type { OpsService } from "./ops.service";
import type { WeeklyService } from "./weekly/weekly.service";
import type { WeeklyClock } from "./weekly/weekly-clock";
import { OpsWorkflowsService } from "./ops-workflows.service";
import { defaultWeeklySettings } from "./weekly/weekly-calendar";
import { NotificationsDigestService } from "../notifications/email/notifications-digest.service";

jest.mock("../common/sanitize", () => ({
  sanitizeRichText: (value: string) => value,
  stripHtml: (value: string) => value,
}));

describe("Scheduled Ops submissions", () => {
  const now = new Date("2026-11-20T16:00:00Z");
  const updateMany = jest.fn<(...args: unknown[]) => Promise<{ count: number }>>();
  const update = jest.fn<(...args: unknown[]) => Promise<object>>().mockResolvedValue({});
  const findMany = jest.fn<() => Promise<unknown[]>>();
  const findDraft = jest.fn<() => Promise<unknown>>();
  const save = jest.fn<(...args: unknown[]) => Promise<object>>().mockResolvedValue({});
  const send = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true);
  const monthlyWorkspace = jest.fn<(...args: unknown[]) => Promise<unknown>>();
  const monthlySave = jest.fn<(...args: unknown[]) => Promise<object>>().mockResolvedValue({});
  const staff = {
    id: "staff",
    userId: "user",
    name: "Staff",
    title: "Consultant",
    dept: "hr",
    role: "staff",
    active: true,
    submissionReminderMinutes: 60,
    user: { email: "staff@example.test", isActive: true, passwordHash: "hashed" },
  };
  const db = {
    opsSubmissionSchedule: { updateMany, update, findMany },
    opsStaff: { findUnique: async () => staff },
    opsWeeklyReport: { findUnique: findDraft },
  } as unknown as PrismaService;
  const config = new ConfigService({
    OPS_EMAIL_JOBS_ENABLED: true,
    OPS_FRONTEND_URL: "https://ops.example.test",
  });
  const service = new OpsWorkflowsService(
    db,
    { workspace: monthlyWorkspace, save: monthlySave } as unknown as OpsService,
    { save } as unknown as WeeklyService,
    { now: () => now } as WeeklyClock,
    { send, isConfigured: () => true } as unknown as EmailService,
    config,
    {} as StorageService,
  );
  const row = {
    id: "schedule",
    staffId: "staff",
    kind: "report",
    target: "2026-11-16",
    runAt: now,
    status: "pending",
    reminderState: "pending",
  };

  beforeEach(() => {
    jest.clearAllMocks();
    updateMany.mockReset();
    findMany.mockReset();
    findDraft.mockReset();
    save.mockResolvedValue({});
    send.mockResolvedValue(true);
    staff.submissionReminderMinutes = 60;
  });

  it.each(["plan", "report"] as const)(
    "automatically submits the latest saved %s draft at the configured time",
    async (kind) => {
      findMany.mockResolvedValue([{ ...row, kind }]);
      findDraft.mockResolvedValue({
        version: 7,
        submittedAt: null,
        submission: { summary: "Latest saved draft" },
      });
      updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 0 });
      await service.tick();
      await service.tick();
      expect(save).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ id: "staff" }),
        "2026-11-16",
        kind,
        { version: 7, submit: true, submission: { summary: "Latest saved draft" } },
      );
      expect(update).toHaveBeenCalledWith({
        where: { id: "schedule" },
        data: { status: "completed", leaseUntil: null, lastError: null },
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([20, 60, 120])(
    "uses the %i minute preference for monthly scheduled submission reminders",
    async (minutes) => {
      staff.submissionReminderMinutes = minutes;
      findMany.mockResolvedValue([
        { ...row, kind: "monthly", runAt: new Date(now.getTime() + minutes * 60000 - 1000) },
      ]);
      updateMany.mockResolvedValue({ count: 1 });
      await service.tick();
      expect(send).toHaveBeenCalledWith(
        "staff@example.test",
        expect.stringContaining("scheduled"),
        expect.stringContaining("update your saved draft"),
      );
      expect(save).not.toHaveBeenCalled();
    },
  );
  it.each(["plan", "report"] as const)(
    "does not send a second weekly %s reminder based on the automatic submission time",
    async (kind) => {
      findMany.mockResolvedValue([{ ...row, kind, runAt: new Date(now.getTime() + 3600000) }]);
      updateMany.mockResolvedValue({ count: 1 });
      await service.tick();
      expect(send).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    },
  );
  it("submits a monthly draft using its claimed schedule when the staff browser session has ended", async () => {
    findMany.mockResolvedValue([{ ...row, kind: "monthly", target: "monthly-report" }]);
    updateMany.mockResolvedValue({ count: 1 });
    monthlyWorkspace.mockResolvedValue({
      revision: 9,
      workspace: { reports: [{ id: "monthly-report", author: "staff", status: "draft" }] },
    });
    await service.tick();
    expect(monthlyWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "scheduler" }),
      "schedule",
    );
    expect(monthlySave).toHaveBeenCalledWith(
      expect.objectContaining({ id: "staff" }),
      "reports",
      { id: "monthly-report", author: "staff", status: "submitted" },
      9,
      "schedule",
    );
  });

  it("records validation failure without emailing a CEO or marking the draft submitted", async () => {
    findMany.mockResolvedValue([row]);
    findDraft.mockResolvedValue({ version: 3, submittedAt: null, submission: {} });
    updateMany.mockResolvedValue({ count: 1 });
    save.mockRejectedValueOnce(new Error("Add your outcomes"));
    await service.tick();
    expect(update).toHaveBeenCalledWith({
      where: { id: "schedule" },
      data: { status: "failed", leaseUntil: null, lastError: "Add your outcomes" },
    });
    expect(send).not.toHaveBeenCalled();
  });
});

type ReminderEntry = {
  id: string;
  submittedAt: Date | null;
  firstSubmittedAt?: Date | null;
  recalledAt?: Date | null;
  returnedAt?: Date | null;
};
type ReminderNotice = {
  userId: string;
  type: "reminder";
  title: string;
  body: string;
  resourceType: string;
  resourceId: string;
  dedupeKey: string;
};

function deadlineFixture(minutes = 60, followingWeek = false) {
  let now = new Date("2026-11-30T08:00:00+03:00");
  const entries = new Map<string, ReminderEntry>();
  const notices: ReminderNotice[] = [];
  const hooks: { onCreate?: () => void } = {};
  const user = {
    id: "user",
    email: "staff@example.test",
    fullName: "Staff",
    passwordHash: "hashed",
  };
  const settings = {
    ...defaultWeeklySettings(),
    startWeek: "2026-11-23",
    planDeadlineTime: "09:00",
    reportDeadlineTime: followingWeek ? "09:00" : "15:00",
    reportDeadlineDay: followingWeek ? 1 : 5,
    reportDeadlineFollowingWeek: followingWeek,
  };
  const send = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true);
  const createMany = jest
    .fn<(...args: unknown[]) => Promise<{ count: number }>>()
    .mockImplementation(async (query) => {
      const { data } = query as { data: ReminderNotice[] };
      let count = 0;
      for (const notice of data) {
        if (
          notices.some((old) => old.userId === notice.userId && old.dedupeKey === notice.dedupeKey)
        )
          continue;
        notices.push(structuredClone(notice));
        count++;
      }
      hooks.onCreate?.();
      return { count };
    });
  const db = {
    opsStaff: {
      findMany: async () => [
        {
          id: "staff",
          createdAt: new Date("2026-01-01"),
          submissionReminderMinutes: minutes,
          user,
        },
      ],
    },
    opsWeeklyReport: {
      findUnique: async ({
        where,
      }: {
        where: { staffId_weekStart_phase: { weekStart: string; phase: string } };
      }) => {
        const key = where.staffId_weekStart_phase;
        return structuredClone(entries.get(`${key.weekStart}:${key.phase}`) ?? null);
      },
    },
    notification: {
      createMany,
      findMany: async () => notices.map((notice) => ({ ...notice, user, isRead: false })),
    },
    notificationPreference: { findMany: async () => [] },
    notificationChannelPreference: { findMany: async () => [] },
  };
  const email = { send, isConfigured: () => true };
  const makeService = () =>
    new OpsWorkflowsService(
      db as never,
      {} as never,
      { settings: async () => ({ configured: true, settings }) } as never,
      { now: () => now } as WeeklyClock,
      email as never,
      new ConfigService({
        OPS_EMAIL_JOBS_ENABLED: true,
        OPS_FRONTEND_URL: "https://ops.example.test",
      }),
      {} as never,
    );
  return {
    service: makeService(),
    makeService,
    digest: new NotificationsDigestService(db as never, email as never),
    send,
    createMany,
    notices,
    hooks,
    at: (value: string) => {
      now = new Date(value);
    },
    entry: (week: string, phase: string, data: Partial<ReminderEntry>) =>
      entries.set(`${week}:${phase}`, { id: `${week}:${phase}`, submittedAt: null, ...data }),
  };
}

describe("Weekly reminder email regression", () => {
  it("sends Friday at 2pm and Monday at 8am without replaying submitted work on Sunday or Monday at 10am", async () => {
    const state = deadlineFixture();
    state.at("2026-11-27T14:00:00+03:00");
    await state.service.sendWeeklyDeadlineReminders();
    state.entry("2026-11-23", "report", { submittedAt: new Date("2026-11-27T14:45:00+03:00") });
    state.at("2026-11-29T10:00:00+03:00");
    await state.service.sendWeeklyDeadlineReminders();
    await state.digest.runDigest();
    state.at("2026-11-30T08:00:00+03:00");
    await state.service.sendWeeklyDeadlineReminders();
    state.entry("2026-11-30", "plan", { submittedAt: new Date("2026-11-30T08:45:00+03:00") });
    state.at("2026-11-30T10:00:00+03:00");
    await state.service.sendWeeklyDeadlineReminders();
    await state.digest.runDigest();
    expect(state.send.mock.calls.map((call) => call[1])).toEqual([
      "Weekly report deadline approaching",
      "Weekly plan deadline approaching",
    ]);
    expect(state.send.mock.calls[0]?.[2]).toContain("15:00");
    expect(state.send.mock.calls[1]?.[2]).toContain("09:00");
  });

  it.each([20, 60, 120])(
    "sends once in the selected %i minute window and never at or after the deadline",
    async (minutes) => {
      const state = deadlineFixture(minutes);
      const deadline = new Date("2026-11-30T09:00:00+03:00").getTime();
      state.at(new Date(deadline - minutes * 60000 - 1).toISOString());
      await state.service.sendWeeklyDeadlineReminders();
      expect(state.send).not.toHaveBeenCalled();
      state.at(new Date(deadline - minutes * 60000).toISOString());
      await Promise.all([
        state.service.sendWeeklyDeadlineReminders(),
        state.makeService().sendWeeklyDeadlineReminders(),
      ]);
      await state.service.sendWeeklyDeadlineReminders();
      expect(state.send).toHaveBeenCalledTimes(1);
      state.at(new Date(deadline).toISOString());
      await state.service.sendWeeklyDeadlineReminders();
      state.at("2026-11-30T10:00:00+03:00");
      await state.service.sendWeeklyDeadlineReminders();
      expect(state.send).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["submittedAt", "firstSubmittedAt", "recalledAt", "returnedAt"] as const)(
    "does not remind about an initial submission recorded by %s",
    async (field) => {
      const state = deadlineFixture();
      state.entry("2026-11-30", "plan", { [field]: new Date("2026-11-30T07:00:00+03:00") });
      await state.service.sendWeeklyDeadlineReminders();
      expect(state.send).not.toHaveBeenCalled();
      expect(state.createMany).not.toHaveBeenCalled();
    },
  );

  it("rechecks submission after claiming a reminder and before sending the email", async () => {
    const state = deadlineFixture();
    state.hooks.onCreate = () =>
      state.entry("2026-11-30", "plan", { submittedAt: new Date("2026-11-30T08:00:01+03:00") });
    await state.service.sendWeeklyDeadlineReminders();
    expect(state.createMany).toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("does not send if processing reaches the deadline after the reminder was claimed", async () => {
    const state = deadlineFixture();
    state.hooks.onCreate = () => state.at("2026-11-30T09:00:00+03:00");
    await state.service.sendWeeklyDeadlineReminders();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("does not send when staff turn off reminders", async () => {
    const state = deadlineFixture(0);
    await state.service.sendWeeklyDeadlineReminders();
    expect(state.send).not.toHaveBeenCalled();
    expect(state.createMany).not.toHaveBeenCalled();
  });

  it("uses the previous reporting week for a configured following-Monday report deadline", async () => {
    const state = deadlineFixture(60, true);
    state.entry("2026-11-30", "plan", { submittedAt: new Date("2026-11-30T07:00:00+03:00") });
    await state.service.sendWeeklyDeadlineReminders();
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.notices[0]?.dedupeKey).toBe("ops-weekly-deadline:2026-11-23:report");
  });
});

describe("Weekly deadline reminders", () => {
  it.each([20, 60, 120])(
    "sends one notification and email within the selected %i minute window",
    async (minutes) => {
      const deadline = new Date("2026-11-20T14:00:00Z");
      let now = new Date(deadline.getTime() - minutes * 60000 - 1);
      const createMany = jest
        .fn<(...args: unknown[]) => Promise<{ count: number }>>()
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValue({ count: 0 });
      const send = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true);
      const db = {
        opsStaff: {
          findMany: async () => [
            {
              id: "staff",
              createdAt: new Date("2026-01-01"),
              submissionReminderMinutes: minutes,
              user: { id: "user", email: "staff@example.test", passwordHash: "hashed" },
            },
          ],
        },
        opsWeeklyReport: { findUnique: async () => null },
        notification: { createMany },
      };
      const service = new OpsWorkflowsService(
        db as never,
        {} as never,
        {
          settings: async () => ({ configured: true, settings: defaultWeeklySettings() }),
        } as never,
        { now: () => now } as WeeklyClock,
        { send, isConfigured: () => true } as never,
        new ConfigService({
          OPS_EMAIL_JOBS_ENABLED: true,
          OPS_FRONTEND_URL: "https://ops.example.test",
        }),
        {} as never,
      );
      await service.sendWeeklyDeadlineReminders();
      expect(createMany).not.toHaveBeenCalled();
      now = new Date(now.getTime() + 2);
      await service.sendWeeklyDeadlineReminders();
      await service.sendWeeklyDeadlineReminders();
      expect(createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skipDuplicates: true,
          data: [
            expect.objectContaining({
              resourceType: "ops-weekly",
              dedupeKey: "ops-weekly-deadline:2026-11-16:report",
            }),
          ],
        }),
      );
      expect(send).toHaveBeenCalledTimes(1);
      now = deadline;
      createMany.mockClear();
      await service.sendWeeklyDeadlineReminders();
      expect(createMany).not.toHaveBeenCalled();
    },
  );
});
