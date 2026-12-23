/**
 * Keeps a day's start times in order when a stop is moved. Without this, moving
 * the 8:30 temple below the 1:30 museum left the day reading 11:30, 1:30, 8:30,
 * and "up next" and today mode followed the list order with the wrong times.
 *
 * - Within one list the time slots stay where they are and the stops move
 *   through them: moving a stop earlier gives it the earlier slot.
 * - Into another day or list the moved stop keeps its time if it fits between
 *   its new neighbours; otherwise it starts when the stop before it ends.
 *
 * Pure, so the mutation and the apps' optimistic update give the same result.
 */

type Timed = { _id: string; startTime?: string; durationMinutes?: number };

const toMin = (hhmm: string | undefined) => {
  const m = hhmm ? /^(\d{1,2}):(\d{2})$/.exec(hhmm) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};
const toHhmm = (minutes: number) => {
  const clamped = Math.max(0, Math.min(23 * 60 + 55, Math.round(minutes / 5) * 5));
  return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
};

/**
 * New start times after a move, by id (only the ones that change).
 * `before` is the destination list before the move (without the moved stop when
 * it came from another list), `after` is the same list after it, moved stop included.
 */
export function retimeAfterMove<T extends Timed>(before: T[], after: T[], movedId: string, sameList: boolean): Map<string, string> {
  const changes = new Map<string, string>();
  if (sameList) {
    const slots = before.map((a) => toMin(a.startTime));
    const ordered = slots.every((s, i) => s !== undefined && (i === 0 || s >= slots[i - 1]!));
    if (!ordered) return changes;
    after.forEach((a, i) => {
      const slot = before[i]!.startTime!;
      if (a.startTime !== slot) changes.set(a._id, slot);
    });
    return changes;
  }

  const at = after.findIndex((a) => a._id === movedId);
  const moved = after[at];
  const mine = toMin(moved?.startTime);
  if (!moved || mine === undefined) return changes;
  const prev = after.slice(0, at).reverse().find((a) => toMin(a.startTime) !== undefined);
  const next = after.slice(at + 1).find((a) => toMin(a.startTime) !== undefined);
  const prevStart = toMin(prev?.startTime);
  const nextStart = toMin(next?.startTime);
  const fits = (prevStart === undefined || mine >= prevStart) && (nextStart === undefined || mine <= nextStart);
  if (fits) return changes;
  const start = prevStart !== undefined ? prevStart + (prev!.durationMinutes ?? 60) : nextStart! - (moved.durationMinutes ?? 60);
  const time = toHhmm(start);
  if (time !== moved.startTime) changes.set(moved._id, time);
  return changes;
}
