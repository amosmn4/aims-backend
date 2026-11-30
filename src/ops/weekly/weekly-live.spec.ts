import { describe, expect, it, jest } from "@jest/globals";
import { liveItems, type LiveTasks } from "./weekly-live";

jest.mock("sanitize-html", () => {
  const { createRequire } = process.getBuiltinModule("module");
  return createRequire(__filename)("sanitize-html");
});

const taskId = "11111111-1111-4111-8111-111111111111";
const item = {
  id: taskId,
  title: "Work on AIMS",
  detail: "",
  status: "planned" as const,
};
const live = (status: string, assignee = "staff-1"): LiveTasks =>
  new Map([
    [
      taskId,
      {
        id: taskId,
        assignee,
        title: "Work on AIMS",
        description: "<p>Done</p>",
        status,
        priority: "High",
        due: "2026-11-13",
      },
    ],
  ]);

describe("liveItems", () => {
  it("shows a plan task as completed once its report marks it done", () => {
    const [row] = liveItems([item], "plan", "staff-1", live("Done"));
    expect(row).toMatchObject({ status: "completed", priority: "High", detail: "<p>Done</p>" });
  });

  it("keeps open plan tasks planned and open report tasks pending", () => {
    expect(liveItems([item], "plan", "staff-1", live("To do"))[0]?.status).toBe("planned");
    expect(liveItems([item], "report", "staff-1", live("To do"))[0]?.status).toBe("pending");
  });

  it("keeps the saved item when the task now belongs to someone else", () => {
    expect(liveItems([item], "plan", "staff-1", live("Done", "staff-2"))[0]).toBe(item);
  });
});
