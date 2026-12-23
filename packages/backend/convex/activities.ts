import { v } from "convex/values";
import { requireStarted, tripUnlocked } from "./lib/billing";
import type { Doc, Id } from "./_generated/dataModel";
import { internalQuery, mutation, type MutationCtx } from "./_generated/server";
import { getMemberActivity, getOwnedActivity, getOwnedTrip } from "./lib/auth";
import { isSubcategoryOf } from "./lib/categories";
import { deleteNotesFor, hasNotes } from "./journal";
import { deleteMemory } from "./memories";
import { deleteVotesFor } from "./groupVotes";
import { activityFields } from "./lib/validators";
import { subtree } from "./lib/subtree";
import { retimeAfterMove } from "./lib/retime";

/** Drops a subcategory that doesn't belong under the activity's category. */
const checkedSubcategory = (category: Doc<"activities">["category"], subcategory?: string) =>
  subcategory && isSubcategoryOf(category ?? "other", subcategory) ? subcategory : undefined;

/** Siblings in display order: same day, same parent (top level when parentId is undefined). */
const siblings = (ctx: MutationCtx, subTripId: Id<"subTrips">, parentId: Id<"activities"> | undefined) =>
  ctx.db
    .query("activities")
    .withIndex("by_subTripId_parentId_order", (q) => q.eq("subTripId", subTripId).eq("parentId", parentId))
    .collect();

/** Rewrites `order` to 0..n-1, touching only rows that changed. */
const renumber = (ctx: MutationCtx, rows: Doc<"activities">[], extra: Partial<Doc<"activities">> = {}) =>
  Promise.all(
    rows.map((a, order) => {
      const changed = a.order !== order || Object.entries(extra).some(([k, val]) => a[k as keyof typeof a] !== val);
      return changed ? ctx.db.patch("activities", a._id, { ...extra, order }) : null;
    }),
  );

/**
 * Marks an activity done or not done. Done also completes everything nested under
 * it; not done also reopens its ancestors (a parent can't be done with open steps).
 */
export const setCompleted = mutation({
  args: { activityId: v.id("activities"), isCompleted: v.boolean() },
  handler: async (ctx, { activityId, isCompleted }) => {
    // Anyone on the trip can check things off.
    const { activity, trip, userId } = await getMemberActivity(ctx, activityId);
    await requireStarted(ctx, trip, userId);
    const completedAt = isCompleted ? Date.now() : undefined;
    const targets = isCompleted ? await subtree(ctx, activity) : [activity];
    if (!isCompleted) {
      for (let id = activity.parentId; id; ) {
        const parent = await ctx.db.get("activities", id);
        if (!parent) break;
        targets.push(parent);
        id = parent.parentId;
      }
    }
    const changed = targets.filter((a) => a.isCompleted !== isCompleted);
    await Promise.all(changed.map((a) => ctx.db.patch("activities", a._id, { isCompleted, completedAt })));
    // The exact rows that flipped, so "Undo" can put back just those.
    return changed.map((a) => a._id);
  },
});

/** Undo for setCompleted: flips exactly the activities it changed back. */
export const restoreCompleted = mutation({
  args: { activityIds: v.array(v.id("activities")), isCompleted: v.boolean() },
  handler: async (ctx, { activityIds, isCompleted }) => {
    if (activityIds.length === 0 || activityIds.length > 200) return;
    const { activity: first } = await getMemberActivity(ctx, activityIds[0]!);
    for (const id of activityIds) {
      const a = await ctx.db.get("activities", id);
      if (!a || a.tripId !== first.tripId) continue;
      if (a.isCompleted !== isCompleted) await ctx.db.patch("activities", id, { isCompleted, completedAt: isCompleted ? Date.now() : undefined });
    }
  },
});

/** Partial edit of an activity's details (inline edit or the edit sheet). */
export const update = mutation({
  args: {
    activityId: v.id("activities"),
    patch: v.object({
      ...activityFields,
      title: v.optional(v.string()),
      description: v.optional(v.string()),
      address: v.optional(v.string()),
      photoUrl: v.optional(v.string()),
    }),
  },
  handler: async (ctx, { activityId, patch }) => {
    const activity = await getOwnedActivity(ctx, activityId);
    const next = { ...patch };
    // Changing the category clears a subcategory that no longer fits; "" clears it on purpose.
    if (patch.category !== undefined || patch.subcategory !== undefined) {
      next.subcategory = checkedSubcategory(patch.category ?? activity.category, patch.subcategory ?? activity.subcategory);
    }
    // A new photo isn't by the photographer credited for the old one.
    const photoCredit = patch.photoUrl !== undefined && patch.photoUrl !== activity.photoUrl ? undefined : activity.photoCredit;
    // A new name or address may be a different place: look it up again next time.
    const movedPlace =
      (patch.title !== undefined && patch.title !== activity.title) || (patch.address !== undefined && patch.address !== activity.address);
    await ctx.db.patch("activities", activityId, {
      ...next,
      photoCredit,
      ...(movedPlace ? { placeId: undefined, placeLookedUp: undefined } : {}),
    });
  },
});

/** Adds an activity at the end of a day, or as the last sub-activity of `parentId`. */
export const create = mutation({
  args: { subTripId: v.id("subTrips"), parentId: v.optional(v.id("activities")), ...activityFields },
  handler: async (ctx, { subTripId, parentId, ...fields }) => {
    const subTrip = await ctx.db.get("subTrips", subTripId);
    if (!subTrip) throw new Error("Day not found");
    await getOwnedTrip(ctx, subTrip.tripId);
    if (parentId) {
      const parent = await getOwnedActivity(ctx, parentId);
      if (parent.subTripId !== subTripId) throw new Error("A sub-activity must be on the same day as its parent");
    }

    // A new open step means its parent (and theirs) isn't done any more.
    for (let id = parentId; id; ) {
      const a = await ctx.db.get("activities", id);
      if (!a) break;
      if (a.isCompleted) await ctx.db.patch("activities", id, { isCompleted: false, completedAt: undefined });
      id = a.parentId;
    }

    const existing = await siblings(ctx, subTripId, parentId);
    return ctx.db.insert("activities", {
      ...fields,
      subcategory: checkedSubcategory(fields.category, fields.subcategory),
      subTripId,
      parentId,
      tripId: subTrip.tripId,
      isCompleted: false,
      order: (existing.at(-1)?.order ?? -1) + 1,
    });
  },
});

/**
 * Moves an activity (with everything nested under it) to `toIndex` among the
 * children of `toParentId` on `toSubTripId`. Leave `toParentId` out to move it to
 * the top level of that day. Siblings on both sides are renumbered.
 */
export const move = mutation({
  args: {
    activityId: v.id("activities"),
    toSubTripId: v.id("subTrips"),
    toIndex: v.number(),
    toParentId: v.optional(v.id("activities")),
  },
  handler: async (ctx, { activityId, toSubTripId, toIndex, toParentId }) => {
    const activity = await getOwnedActivity(ctx, activityId);
    const target = await ctx.db.get("subTrips", toSubTripId);
    if (!target || target.tripId !== activity.tripId) throw new Error("Day not found");

    const tree = await subtree(ctx, activity);
    if (toParentId) {
      if (tree.some((a) => a._id === toParentId)) throw new Error("Can't move an activity inside itself");
      const parent = await getOwnedActivity(ctx, toParentId);
      if (parent.subTripId !== toSubTripId) throw new Error("Parent is on a different day");
    }

    const sameList = activity.subTripId === toSubTripId && activity.parentId === toParentId;
    const original = await siblings(ctx, activity.subTripId, activity.parentId);
    const source = original.filter((a) => a._id !== activityId);
    const dest = sameList ? [...source] : await siblings(ctx, toSubTripId, toParentId);
    const destBefore = sameList ? original : [...dest];
    dest.splice(Math.max(0, Math.min(toIndex, dest.length)), 0, activity);

    await renumber(ctx, dest, { subTripId: toSubTripId, parentId: toParentId });
    // Keep the day's times in order (lib/retime.ts).
    const times = retimeAfterMove(destBefore, dest, activityId, sameList);
    await Promise.all([...times].map(([id, startTime]) => ctx.db.patch("activities", id as Id<"activities">, { startTime })));
    if (!sameList) await renumber(ctx, source);
    // Descendants follow their parent to the new day.
    if (activity.subTripId !== toSubTripId) {
      await Promise.all(tree.slice(1).map((a) => ctx.db.patch("activities", a._id, { subTripId: toSubTripId })));
    }
  },
});

/** Deletes an activity and everything nested under it. */
export const remove = mutation({
  args: { activityId: v.id("activities") },
  handler: async (ctx, { activityId }) => {
    const activity = await getOwnedActivity(ctx, activityId);
    const tree = await subtree(ctx, activity);
    // Photos attached to these activities go with them.
    for (const a of tree) {
      const photos = await ctx.db.query("memories").withIndex("by_activityId", (q) => q.eq("activityId", a._id)).collect();
      await Promise.all(photos.map((m) => deleteMemory(ctx, m._id, m.storageId)));
    }
    await deleteNotesFor(ctx, tree.map((a) => a._id));
    await deleteVotesFor(ctx, activity.tripId, tree.map((a) => a._id));
    await Promise.all(tree.map((a) => ctx.db.delete("activities", a._id)));
    await renumber(ctx, await siblings(ctx, activity.subTripId, activity.parentId));
  },
});

/** The day the organizer wants re-planned, in the compact shape the model reads. */
export const dayForReplan = internalQuery({
  args: { subTripId: v.id("subTrips"), userId: v.string() },
  handler: async (ctx, { subTripId, userId }) => {
    const day = await ctx.db.get("subTrips", subTripId);
    const trip = day && (await ctx.db.get("trips", day.tripId));
    if (!day || !trip || trip.userId !== userId) return null;
    const top = await ctx.db
      .query("activities")
      .withIndex("by_subTripId_parentId_order", (q) => q.eq("subTripId", subTripId).eq("parentId", undefined))
      .collect();
    return {
      locked: !(await tripUnlocked(ctx, trip)),
      tripTitle: trip.title,
      destination: trip.destination,
      dayNumber: day.dayNumber,
      date: day.date,
      location: day.location,
      activities: top.map((a) => ({
        id: a._id as string,
        title: a.title,
        category: a.category ?? "other",
        startTime: a.startTime,
        durationMinutes: a.durationMinutes,
        address: a.address,
        description: a.description.slice(0, 200),
        done: a.isCompleted,
      })),
    };
  },
});

/**
 * Applies a re-plan: kept activities move to their new time and place in the
 * order, new ones are added, and the rest are removed. Anything with photos is
 * never removed; it stays at the end of the day instead.
 */
export const applyReplan = mutation({
  args: {
    subTripId: v.id("subTrips"),
    activities: v.array(
      v.union(
        v.object({ keepId: v.id("activities"), startTime: v.optional(v.string()), durationMinutes: v.optional(v.number()) }),
        v.object(activityFields),
      ),
    ),
  },
  handler: async (ctx, { subTripId, activities }) => {
    const day = await ctx.db.get("subTrips", subTripId);
    if (!day) throw new Error("Day not found");
    await getOwnedTrip(ctx, day.tripId);
    const current = await siblings(ctx, subTripId, undefined);
    const byId = new Map(current.map((a) => [a._id as string, a]));
    const kept = new Set<string>();

    let order = 0;
    for (const item of activities) {
      if ("keepId" in item) {
        if (!byId.has(item.keepId) || kept.has(item.keepId)) continue;
        kept.add(item.keepId);
        // Only what the plan sets: a kept stop without a time keeps its own.
        const timing = Object.fromEntries(Object.entries({ startTime: item.startTime, durationMinutes: item.durationMinutes }).filter(([, val]) => val !== undefined));
        await ctx.db.patch("activities", item.keepId, { order: order++, ...timing });
      } else {
        const subcategory = item.subcategory && isSubcategoryOf(item.category ?? "other", item.subcategory) ? item.subcategory : undefined;
        await ctx.db.insert("activities", { ...item, subcategory, tripId: day.tripId, subTripId, isCompleted: false, order: order++ });
      }
    }
    for (const a of current) {
      if (kept.has(a._id)) continue;
      const tree = await subtree(ctx, a);
      const photos = await Promise.all(tree.map((x) => ctx.db.query("memories").withIndex("by_activityId", (q) => q.eq("activityId", x._id)).first()));
      // Anything with photos or journal notes stays, moved to the end of the day.
      if (photos.some(Boolean) || (await hasNotes(ctx, tree.map((x) => x._id)))) await ctx.db.patch("activities", a._id, { order: order++ });
      else {
        await deleteVotesFor(ctx, day.tripId, tree.map((x) => x._id));
        await Promise.all(tree.map((x) => ctx.db.delete("activities", x._id)));
      }
    }
  },
});

/**
 * "Running late": moves the start time of every open stop on a day (steps
 * included) by `minutes`, keeping them on the same day. Done stops don't move.
 * Returns how many moved; calling again with the opposite sign undoes it.
 */
export const shiftTimes = mutation({
  args: { subTripId: v.id("subTrips"), minutes: v.number() },
  handler: async (ctx, { subTripId, minutes }) => {
    const day = await ctx.db.get("subTrips", subTripId);
    if (!day) throw new Error("Day not found");
    await getOwnedTrip(ctx, day.tripId);
    const delta = Math.round(minutes);
    if (delta === 0 || Math.abs(delta) > 12 * 60) throw new Error("Shift by up to 12 hours");
    const rows = await ctx.db
      .query("activities")
      .withIndex("by_subTripId_order", (q) => q.eq("subTripId", subTripId))
      .collect();
    let moved = 0;
    for (const a of rows) {
      const m = a.startTime ? /^(\d{1,2}):(\d{2})$/.exec(a.startTime) : null;
      if (a.isCompleted || !m) continue;
      const next = Math.max(0, Math.min(23 * 60 + 59, Number(m[1]) * 60 + Number(m[2]) + delta));
      await ctx.db.patch("activities", a._id, { startTime: `${String(Math.floor(next / 60)).padStart(2, "0")}:${String(next % 60).padStart(2, "0")}` });
      moved++;
    }
    return moved;
  },
});
