export type Day = string;

const millisecondsPerDay = 86_400_000;

/** Creating a format takes about 100 times longer than using it. */
const formats = new Map<string, Intl.DateTimeFormat>();

function getFormat(timeZone: string): Intl.DateTimeFormat {
  const format =
    formats.get(timeZone) ??
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
  formats.set(timeZone, format);
  return format;
}

function readOffset(instant: Date, timeZone: string): number {
  const parts = getFormat(timeZone).formatToParts(instant);
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const local = Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'), read('second'));
  return local - Math.floor(instant.getTime() / 1000) * 1000;
}

export function toInstant(day: Day, time: string, timeZone: string): Date {
  const local = Date.parse(`${day}T${time}Z`);
  const firstGuess = local - readOffset(new Date(local), timeZone);
  return new Date(local - readOffset(new Date(firstGuess), timeZone));
}

export function noonOf(day: Day, timeZone: string): Date {
  return toInstant(day, '12:00:00', timeZone);
}

export function dayOf(instant: Date, timeZone: string): Day {
  return new Date(instant.getTime() + readOffset(instant, timeZone)).toISOString().slice(0, 10);
}

export function addDays(day: Day, count: number): Day {
  return new Date(Date.parse(day) + count * millisecondsPerDay).toISOString().slice(0, 10);
}

/** The last day of a month that has no such day. */
export function subtractMonths(day: Day, count: number): Day {
  const [year, month, dayOfMonth] = day.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(year, month - count, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 - count, Math.min(dayOfMonth, lastDay))).toISOString().slice(0, 10);
}

export function firstDayPricedAfter(change: Date, timeZone: string): Day {
  const day = dayOf(change, timeZone);
  return noonOf(day, timeZone) >= change ? day : addDays(day, 1);
}
