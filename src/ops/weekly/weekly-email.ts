import { stripHtml } from "../../common/sanitize";
import { sanitizeTaskDescription } from "../task-sanitization";
import { checklistProgress } from "../task-content";
import type { WeeklyPhase, WeeklySubmission } from "./weekly.schemas";
import type { WeeklyService } from "./weekly.service";

type Overview = Awaited<ReturnType<WeeklyService["overview"]>>;
export const escapeEmail = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );
const escapePlain = (value: string) => escapeEmail(stripHtml(value));
const taskStatus = (status: string) =>
  status.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());

const emailText = (value: string) =>
  stripHtml(
    value.replace(/<li\b[^>]*>/gi, "\n  - ").replace(/<\/(p|div|li)>|<br\s*\/?>/gi, "\n"),
  ).trim();
function deliverableStatus(tag: string) {
  const status = tag.match(/data-status="([a-z_]+)"/)?.[1];
  const date = tag.match(/data-target-date="([0-9-]+)"/)?.[1];
  if (status && status !== "pending") return `${taskStatus(status)}${date ? ` to ${date}` : ""}`;
  return /data-checked="true"/.test(tag) ? "Completed" : "Pending";
}
function deliverables(item: WeeklySubmission["items"][number]) {
  const html = sanitizeTaskDescription(item.detail, item.subtasks);
  return [
    ...html.matchAll(/<li\b([^>]*data-type="taskItem"[^>]*)>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/gi),
  ]
    .map((match) => ({
      title: stripHtml(match[2] ?? "").trim(),
      status: deliverableStatus(match[1] ?? ""),
    }))
    .filter((row) => row.title);
}
function instructions(item: WeeklySubmission["items"][number]) {
  const html = sanitizeTaskDescription(item.detail, item.subtasks);
  return html.split('<ul data-type="taskList"')[0]!.trim();
}
function progressLine(item: WeeklySubmission["items"][number]) {
  const progress = checklistProgress(sanitizeTaskDescription(item.detail, item.subtasks));
  return progress.total ? `${progress.done} of ${progress.total} deliverables completed` : "";
}
const cell = "padding:8px;border-bottom:1px solid #e5e7eb;vertical-align:top;text-align:left";
const head = "padding:8px;border-bottom:2px solid #d1d5db;text-align:left;font-size:13px";

export function renderWeeklyEmail(data: Overview, phase: WeeklyPhase, origin: string) {
  const label = phase === "plan" ? "plans" : "reports";
  const subject = `Amsol weekly ${label} | Week of ${data.weekStart}`;
  const rows = data.staff.map((person) => {
    const row = person[phase];
    const submitted = !!row?.submittedAt;
    const status = submitted
      ? `Submitted${row?.late ? " late" : ""}`
      : row?.returnedAt
        ? "Returned for correction"
        : row
          ? "Draft, not submitted"
          : "Not submitted";
    const counts =
      submitted && row
        ? Object.entries(row.counts)
            .map(([key, count]) => `${count} ${key.replaceAll("_", " ")}`)
            .join(", ")
        : "";
    const brief = submitted && row ? (row.submission.note ?? "") : "";
    const url = `${origin}/weekly-reports?week=${data.weekStart}&phase=${phase}&staff=${encodeURIComponent(person.id)}`;
    return {
      name: person.name,
      url,
      status,
      brief,
      hasTaskNotes:
        submitted &&
        !!row?.submission.items.some((item) => item.outcome && stripHtml(item.outcome).trim()),
      counts,
      submission: submitted ? row?.submission : null,
    };
  });
  const done = rows.filter((row) => row.submission);
  const missing = rows.filter((row) => !row.submission);
  const submitted = done.length;
  const objective = phase === "plan" ? "Weekly objective" : "Executive summary";
  const detailText = (row: (typeof rows)[number]) =>
    [
      row.submission!.title && `Title: ${row.submission!.title}`,
      row.submission!.summary && `${objective}: ${stripHtml(row.submission!.summary)}`,
      row.brief && `Notes: ${stripHtml(row.brief)}`,
      ...(row.submission!.leave ?? []).map(
        (leave) => `Leave: ${leave.start} to ${leave.end}${leave.note ? ` | ${leave.note}` : ""}`,
      ),
      ...row.submission!.items.map((item) =>
        [
          `- ${stripHtml(item.title)} (${taskStatus(item.status)})${item.due ? ` | Due ${item.due}` : ""}${item.priority ? ` | Priority ${item.priority}` : ""}`,
          stripHtml(instructions(item)) && `    ${emailText(instructions(item))}`,
          ...deliverables(item).map((entry) => `    ${entry.title} [${entry.status}]`),
          item.outcome && `    Outcome: ${emailText(item.outcome)}`,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
      row.submission!.noWorkReason &&
        `No work / absence: ${emailText(row.submission!.noWorkReason)}`,
      row.submission!.blockers && `Challenges and blockers: ${emailText(row.submission!.blockers)}`,
      row.submission!.nextWeek && `Next week: ${emailText(row.submission!.nextWeek)}`,
    ]
      .filter(Boolean)
      .join("\n");
  const text = [
    subject,
    `Reporting week: ${data.weekStart} to ${data.weekEnd}`,
    `${submitted} of ${rows.length} staff submitted.`,
    `Submitted (${submitted}):\n${done.map((row) => `- ${row.name}: ${row.status}${row.counts ? ` | ${row.counts}` : ""}`).join("\n") || "- None"}`,
    `Not submitted (${missing.length}):\n${missing.map((row) => `- ${row.name}: ${row.status}`).join("\n") || "- None"}`,
    ...done.map((row) => `${row.name}\n${detailText(row)}\n${row.url}`),
  ].join("\n\n");
  const taskRows = (row: (typeof rows)[number]) =>
    row
      .submission!.items.map((item) => {
        const list = deliverables(item);
        return `<tr><td style="${cell}"><strong>${escapeEmail(stripHtml(item.title))}</strong>${item.due || item.priority ? `<br><small style="color:#6b7280">${item.due ? `Due ${escapeEmail(item.due)}` : ""}${item.due && item.priority ? " | " : ""}${item.priority ? `Priority ${escapeEmail(item.priority)}` : ""}</small>` : ""}${instructions(item) ? `<div style="margin-top:6px;font-size:13px;color:#374151">${instructions(item)}</div>` : ""}${list.length ? `<ul style="margin:6px 0 0;padding-left:18px;color:#374151;font-size:13px">${list.map((entry) => `<li>${escapeEmail(entry.title)} <span style="color:#6b7280">[${escapeEmail(entry.status)}]</span></li>`).join("")}</ul>` : ""}${progressLine(item) ? `<div style="margin-top:4px;font-size:12px;color:#6b7280">${progressLine(item)}</div>` : ""}</td><td style="${cell}">${escapeEmail(taskStatus(item.status))}</td>${row.hasTaskNotes ? `<td style="${cell};white-space:pre-wrap">${escapeEmail(stripHtml(item.outcome ?? ""))}</td>` : ""}</tr>`;
      })
      .join("");
  const details = (row: (typeof rows)[number]) =>
    `<details style="margin:10px 0;border:1px solid #d1d5db;border-radius:8px;padding:10px 14px"><summary style="cursor:pointer;font-weight:bold">${escapeEmail(row.name)} <span style="font-weight:normal;color:#4b5563">| ${escapeEmail(row.status)}${row.counts ? ` | ${escapeEmail(row.counts)}` : ""}</span></summary><div style="margin-top:10px">${row.submission!.title ? `<h3 style="font-size:15px;margin:0 0 8px">${escapeEmail(row.submission!.title)}</h3>` : ""}${row.submission!.summary ? `<p style="white-space:pre-wrap"><strong>${objective}:</strong> ${escapePlain(row.submission!.summary)}</p>` : ""}${row.brief ? `<p style="white-space:pre-wrap"><strong>Notes:</strong> ${escapePlain(row.brief)}</p>` : ""}${(row.submission!.leave ?? []).map((leave) => `<p><strong>Leave:</strong> ${escapeEmail(leave.start)} to ${escapeEmail(leave.end)}${leave.note ? ` | ${escapeEmail(leave.note)}` : ""}</p>`).join("")}${row.submission!.items.length ? `<table style="width:100%;border-collapse:collapse"><thead><tr><th style="${head}">Task</th><th style="${head}">Status</th>${row.hasTaskNotes ? `<th style="${head}">Outcome</th>` : ""}</tr></thead><tbody>${taskRows(row)}</tbody></table>` : ""}${row.submission!.noWorkReason ? `<p><strong>No work / absence:</strong> ${escapePlain(row.submission!.noWorkReason)}</p>` : ""}${row.submission!.blockers ? `<p style="white-space:pre-wrap"><strong>Challenges and blockers:</strong> ${escapePlain(row.submission!.blockers)}</p>` : ""}${row.submission!.nextWeek ? `<p style="white-space:pre-wrap"><strong>Next week:</strong> ${escapePlain(row.submission!.nextWeek)}</p>` : ""}<p><a href="${escapeEmail(row.url)}" style="color:#1557a4">Open in Amsol Ops</a></p></div></details>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:#f3f4f6;color:#111827;font-family:Arial,sans-serif"><main style="max-width:760px;margin:24px auto;padding:24px;background:#fff;border:1px solid #d1d5db"><h1 style="font-size:22px;margin:0 0 4px">Weekly staff ${label}</h1><p style="margin:0 0 16px;color:#4b5563">${escapeEmail(data.weekStart)} to ${escapeEmail(data.weekEnd)} | Africa/Nairobi</p>${rows.length ? `<p style="font-size:16px"><strong>${submitted} of ${rows.length} staff submitted</strong></p><table style="width:100%;border-collapse:collapse;margin-bottom:18px"><thead><tr><th style="${head}">Submitted (${submitted})</th><th style="${head}">Not submitted (${missing.length})</th></tr></thead><tbody><tr><td style="${cell};width:50%">${done.map((row) => `<div style="margin-bottom:6px"><a href="${escapeEmail(row.url)}" style="color:#1557a4">${escapeEmail(row.name)}</a><br><small style="color:#6b7280">${escapeEmail(row.status)}${row.counts ? ` | ${escapeEmail(row.counts)}` : ""}</small></div>`).join("") || "None"}</td><td style="${cell};width:50%">${missing.map((row) => `<div style="margin-bottom:6px">${escapeEmail(row.name)}<br><small style="color:#6b7280">${escapeEmail(row.status)}</small></div>`).join("") || "None"}</td></tr></tbody></table>${done.length ? `<h2 style="font-size:16px;margin:18px 0 6px">Submission details</h2>${done.map(details).join("")}` : ""}` : "<p>No staff are expected for this week.</p>"}<p style="font-size:13px;color:#4b5563">This email is a snapshot. Open a submission to see it in full in Amsol Ops.</p></main></body></html>`;
  return { subject, html, text };
}
