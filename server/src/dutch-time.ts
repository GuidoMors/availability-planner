/** Schedules are plain clock times. They always mean Dutch time. */
export const ZONE = "Europe/Amsterdam";
const parts = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const DAY = 86_400_000;

/** What the Dutch clock shows at a moment, written as if it were UTC. */
function wall(at: number): number {
  const p = Object.fromEntries(parts.formatToParts(at).map(part => [part.type, Number(part.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}
/** The moment at which the Dutch clock shows this many minutes after midnight on a date (YYYY-MM-DD). */
export function dutchMoment(date: string, minutes: number): number {
  const wanted = Date.parse(`${date}T00:00:00.000Z`) + minutes * 60_000;
  const first = wanted - (wall(wanted) - wanted);
  return wanted - (wall(first) - first);
}
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY).toISOString().slice(0, 10);
/** The Monday of the week it is now in the Netherlands. */
export function dutchWeekStart(now = Date.now()): string {
  const today = new Date(wall(now));
  return addDays(today.toISOString().slice(0, 10), -((today.getUTCDay() + 6) % 7));
}
/** Joins reserved quarters into sessions, also across midnight and from one week into the next. */
export function sessionsOf(weeks: { weekStart: string; grid: boolean[][] }[]): { start: number; end: number }[] {
  const sessions: { start: number; end: number }[] = [];
  for (const { weekStart, grid } of weeks) grid.forEach((row, day) => {
    const date = addDays(weekStart, day);
    for (let slot = 0; slot < row.length;) {
      if (!row[slot]) { slot++; continue; }
      const from = slot;
      while (slot < row.length && row[slot]) slot++;
      const start = dutchMoment(date, from * 15), end = dutchMoment(date, slot * 15), last = sessions[sessions.length - 1];
      if (last?.end === start) last.end = end;
      else sessions.push({ start, end });
    }
  });
  return sessions;
}
