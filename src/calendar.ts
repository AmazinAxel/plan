import type { Data } from "./plan-store";

// Read-only iCalendar feed of every dated entry (GET /api/cal.ics), for a
// phone/desktop calendar to subscribe to. The calendar app owns reminders
// (VALARM), so the server runs no scheduler. VEVENT, not VTODO: subscribed
// VTODOs are ignored by most calendar apps.
//
// `Entry.due` = "YYYY-MM-DD" (all-day) or "YYYY-MM-DDTHH:MM" (local time).
// Times are emitted floating (no TZID) = the device's own zone, which is the
// zone they were typed in.

const DUE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

// RFC 5545 TEXT escaping.
const esc = (s: string) => s.replace(/[\\;,]/g, (c) => "\\" + c).replace(/\r?\n/g, "\\n");

// RFC 5545 line folding: 75 octets max, continuation lines start with a space.
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let cur = "", len = 0;
  for (const ch of line) {
    const n = new TextEncoder().encode(ch).length;
    if (len + n > (out.length ? 74 : 75)) { out.push(cur); cur = ""; len = 0; }
    cur += ch; len += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

function nextDay(y: number, m: number, d: number): string {
  const t = new Date(Date.UTC(y, m - 1, d + 1));
  return t.toISOString().slice(0, 10).replace(/-/g, "");
}

export function buildIcs(data: Data): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//plan//EN", "CALSCALE:GREGORIAN",
    "X-WR-CALNAME:Plan", "REFRESH-INTERVAL;VALUE=DURATION:PT15M", "X-PUBLISHED-TTL:PT15M",
  ];
  for (const plan of data.plans) {
    for (const list of plan.lists) {
      for (const e of list.entries) {
        const m = e.due && DUE_RE.exec(e.due);
        if (!m) continue;
        const [, y, mo, d, hh, mm] = m;
        const date = `${y}${mo}${d}`;
        const summary = e.text.split("\n")[0] || "(image)";
        lines.push("BEGIN:VEVENT", `UID:${e.id}@plan`, `DTSTAMP:${stamp}`);
        if (hh) lines.push(`DTSTART:${date}T${hh}${mm}00`, "DURATION:PT30M");
        else lines.push(`DTSTART;VALUE=DATE:${date}`, `DTEND;VALUE=DATE:${nextDay(+y, +mo, +d)}`, "TRANSP:TRANSPARENT");
        lines.push(`SUMMARY:${esc(summary)}`, `DESCRIPTION:${esc(`${plan.name} / ${list.name}${e.text.includes("\n") ? "\n\n" + e.text : ""}`)}`);
        // Alarm at the due time; all-day at 9:00 that day (start = local midnight).
        lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(summary)}`, `TRIGGER:${hh ? "PT0S" : "PT9H"}`, "END:VALARM");
        lines.push("END:VEVENT");
      }
    }
  }
  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
