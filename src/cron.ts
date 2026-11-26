const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const defaultTimezone = 'Asia/Shanghai';

export function localTimeFormatter(timeZone: string) {
  if (!timeZone || /^[+-]/.test(timeZone)) throw new RangeError('Expected an IANA timezone');
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone, month: 'numeric', day: 'numeric', weekday: 'short',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    });
  } catch {
    throw new RangeError('Expected an IANA timezone');
  }
}

export function localTimeParts(format: Intl.DateTimeFormat, time: number) {
  const parts = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, value]));
  return { month: Number(parts.month), day: Number(parts.day), weekday: weekdays.indexOf(parts.weekday!),
    hour: Number(parts.hour), minute: Number(parts.minute) };
}

function parseField(field: string, min: number, max: number) {
  const values = new Set<number>();
  for (const item of field.split(',')) {
    const match = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d+))?$/.exec(item);
    if (!match) throw new RangeError('Invalid cron field');
    const [, star, first, last, stepText] = match;
    const start = star ? min : Number(first);
    const end = star ? max : last === undefined ? start : Number(last);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1
      || (stepText !== undefined && !star && last === undefined)) throw new RangeError('Invalid cron field');
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

export function nextCronOccurrence(expression: string, timezone: string, afterMs: number) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new RangeError('Expected five cron fields');
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const minutes = parseField(minute, 0, 59);
  const hours = parseField(hour, 0, 23);
  const days = parseField(dom, 1, 31);
  const months = parseField(month, 1, 12);
  const daysOfWeek = parseField(dow, 0, 7);
  if (daysOfWeek.has(7)) daysOfWeek.add(0);
  const bothDays = dom.startsWith('*') || dow.startsWith('*');
  const matchesDate = (m: number, d: number, w: number) =>
    months.has(m) && (bothDays ? days.has(d) && daysOfWeek.has(w) : days.has(d) || daysOfWeek.has(w));
  const format = localTimeFormatter(timezone);
  const start = (Math.floor(afterMs / minuteMs) + 1) * minuteMs;
  const firstDay = Math.floor(start / dayMs) * dayMs;
  // Include the leap-day gap across non-leap centuries. Skip UTC days whose
  // neighboring calendar dates cannot match in any timezone.
  for (let day = firstDay; day <= firstDay + 8 * 366 * dayMs; day += dayMs) {
    const possibleDate = [day - dayMs, day, day + dayMs].some(ms => {
      const date = new Date(ms);
      return matchesDate(date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay());
    });
    if (!possibleDate) continue;
    // Walk real instants so skipped local minutes never fire and repeated ones
    // during a fall-back remain distinct occurrences.
    for (let time = Math.max(day, start); time < day + dayMs; time += minuteMs) {
      const part = localTimeParts(format, time);
      if (hours.has(part.hour) && minutes.has(part.minute) && matchesDate(part.month, part.day, part.weekday)) return time;
    }
  }
  throw new RangeError('Cron expression has no occurrence within eight years');
}
