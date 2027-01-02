/**
 * Filling in energy for the time the app got no data, from the history that
 * myenergi keeps. The history has one record per hour, so only hours that lie
 * wholly inside a gap are used. That way no energy is counted twice.
 */
import { HistoryRecord, MyEnergi } from 'myenergi-api';

const HOUR = 60 * 60 * 1000;

/** A gap of whole hours, in milliseconds since 1970. */
export interface EnergyGap {
  from: number;
  to: number;
}

/** The longest time that is filled in. */
export const MAX_GAP = 7 * 24 * HOUR;

/** The history of an hour can be behind for a while after the hour has ended. */
export const HISTORY_DELAY = 15 * 60 * 1000;

/** The whole hours between two times, or null when there are none. */
export function toWholeHours(from: number, to: number): EnergyGap | null {
  const gap = { from: Math.ceil(Math.max(from, to - MAX_GAP) / HOUR) * HOUR, to: Math.floor(to / HOUR) * HOUR };
  return gap.to > gap.from ? gap : null;
}

/**
 * The history records of a gap, or null when myenergi did not give them all.
 * A failed request gives no records, just like a day without data.
 */
export async function readGapHistory(client: MyEnergi, id: string, gap: EnergyGap): Promise<HistoryRecord[] | null> {
  const records: HistoryRecord[] = [];
  let from = gap.from;
  while (from < gap.to) {
    // One request per day in UTC.
    const start = new Date(from);
    const end = Math.min(gap.to, Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + 1));
    const day = await client.getDayHourHistory(id, start.getUTCFullYear(), start.getUTCMonth() + 1,
      start.getUTCDate(), start.getUTCHours(), (end - from) / HOUR);
    if (!day || day.length === 0)
      return null;
    records.push(...day.filter(record => isInside(record, from, end)));
    from = end;
  }
  return records;
}

/** Whether a record is of an hour in the range. The hour is left out when 0. */
function isInside(record: HistoryRecord, from: number, to: number): boolean {
  if (record.yr === undefined || record.mon === undefined || record.dom === undefined)
    return true;
  const time = Date.UTC(record.yr, record.mon - 1, record.dom, record.hr ?? 0);
  return time >= from && time < to;
}
