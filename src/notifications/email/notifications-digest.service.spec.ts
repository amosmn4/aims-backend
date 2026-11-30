import { describe, expect, it, jest } from "@jest/globals";
import { NotificationsDigestService } from "./notifications-digest.service";
import type { PrismaService } from "../../prisma/prisma.service";
import type { EmailService } from "./email.service";

describe("Notification digest after Ops reporting cutover", () => {
  const notice = (type: string, resourceType: string | null, title: string) => ({
    userId: "staff",
    type,
    resourceType,
    title,
    body: "Notification body",
    user: { email: "staff@example.test", fullName: "Staff" },
  });
  const fixture = (items: ReturnType<typeof notice>[]) => {
    const send = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true);
    const db = {
      notification: { findMany: async () => items },
      notificationPreference: { findMany: async () => [] },
      notificationChannelPreference: { findMany: async () => [] },
    };
    return {
      send,
      service: new NotificationsDigestService(
        db as never,
        { isConfigured: () => true, send } as never,
      ),
    };
  };

  it("never replays unread weekly deadline reminders in a later daily digest", async () => {
    const { service, send } = fixture([
      notice("reminder", "ops-weekly", "Weekly plan deadline approaching"),
      notice("reminder", "ops-weekly", "Weekly report deadline approaching"),
    ]);
    await expect(service.runDigest()).resolves.toMatchObject({ sent: 0 });
    await expect(service.runDigest()).resolves.toMatchObject({ sent: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps task updates, manual reminders and other weekly events in the digest", async () => {
    const { service, send } = fixture([
      notice("reminder", "ops-weekly", "Weekly plan deadline approaching"),
      notice("task_assigned", "task", "New task"),
      notice("reminder", null, "Call the client"),
      notice("reminder", "project", "Review the project"),
      notice("comment_reply", "ops-weekly", "A reply to your weekly submission"),
    ]);
    await expect(service.runDigest()).resolves.toMatchObject({ sent: 1 });
    const html = String(send.mock.calls[0]?.[2]);
    expect(html).not.toContain("deadline approaching");
    for (const title of [
      "New task",
      "Call the client",
      "Review the project",
      "A reply to your weekly submission",
    ])
      expect(html).toContain(title);
  });

  it("excludes obsolete reporting alerts and keeps unrelated task emails", async () => {
    const findMany = jest.fn<(...args: unknown[]) => Promise<unknown[]>>().mockResolvedValue([
      {
        userId: "staff",
        type: "task_assigned",
        title: "New task",
        body: "Assigned work",
        user: { email: "staff@example.test", fullName: "Staff" },
      },
    ]);
    const send = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true);
    const db = {
      notification: { findMany },
      notificationPreference: {
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      },
      notificationChannelPreference: {
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      },
    } as unknown as PrismaService;
    const service = new NotificationsDigestService(db, {
      isConfigured: () => true,
      send,
    } as unknown as EmailService);
    await expect(service.runDigest()).resolves.toMatchObject({ sent: 1 });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isRead: false,
          type: { notIn: ["report_due", "report_submitted", "report_reviewed", "report_comment"] },
        },
      }),
    );
    expect(send).toHaveBeenCalledWith(
      "staff@example.test",
      expect.any(String),
      expect.stringContaining("New task"),
    );
  });
});
