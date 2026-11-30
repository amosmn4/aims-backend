import type { OpsTask, Prisma } from "@prisma/client";
import { taskOutcome } from "../task-content";
import { weeklySubmissionSchema, type WeeklyPhase, type WeeklySubmission } from "./weekly.schemas";

type LiveTask = Pick<
  OpsTask,
  "id" | "assignee" | "title" | "description" | "status" | "priority" | "due"
>;
export type LiveTasks = Map<string, LiveTask>;
const priorities = ["Urgent", "High", "Medium", "Low"] as const;

export async function loadLiveTasks(
  db: Prisma.TransactionClient,
  rows: { submission: Prisma.JsonValue }[],
): Promise<LiveTasks> {
  const ids = new Set<string>();
  for (const row of rows) {
    const parsed = weeklySubmissionSchema.safeParse(row.submission);
    if (parsed.success) for (const item of parsed.data.items) ids.add(item.taskId ?? item.id);
  }
  if (!ids.size) return new Map();
  const tasks = await db.opsTask.findMany({
    where: { id: { in: [...ids] } },
    select: {
      id: true,
      assignee: true,
      title: true,
      description: true,
      status: true,
      priority: true,
      due: true,
    },
  });
  return new Map(tasks.map((task) => [task.id, task]));
}

export function liveItems(
  items: WeeklySubmission["items"],
  phase: WeeklyPhase,
  staffId: string,
  live: LiveTasks,
): WeeklySubmission["items"] {
  return items.map((item) => {
    const task = live.get(item.taskId ?? item.id);
    if (!task || task.assignee !== staffId) return item;
    const priority = priorities.find((value) => value === task.priority) ?? item.priority;
    return {
      ...item,
      title: task.title,
      detail: task.description ?? item.detail,
      status: phase === "plan" && task.status === "To do" ? "planned" : taskOutcome(task.status),
      due: task.due,
      ...(priority ? { priority } : {}),
    };
  });
}

export function uniqueItems<T extends { id: string; taskId?: string | undefined }>(items: T[]) {
  const merged = new Map<string, T>();
  for (const item of items) merged.set(item.taskId ?? item.id, item);
  return [...merged.values()];
}
