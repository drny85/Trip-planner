import { deleteTripChat } from "./chat";
import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation, type MutationCtx, query, type QueryCtx } from "./_generated/server";
import { deleteTripBookings } from "./bookings";
import { deleteTripFares } from "./fares";
import { translator } from "@trip/i18n";
import { findMembership, getOptionalUserId, getOwnedTrip, getUserId } from "./lib/auth";
import { countTrip, tripAllowance } from "./lib/billing";
import { copyTripTree, isIsoDate } from "./lib/copyTrip";
import { insertTripTree } from "./lib/insertTripTree";
import { languageOf } from "./lib/notify";
import { newToken } from "./lib/tokens";
import { pickUpNext, type UpNext } from "./lib/upNext";
import { buildTree } from "./lib/tree";
import { tripTreeInput } from "./lib/validators";
import type { PublicTripDetails, TripDetails } from "./lib/types";
import { deleteJournal } from "./journal";
import { deleteTripVotes } from "./groupVotes";

/** Trips the user owns or has joined, soonest first. */
export async function myTrips(ctx: QueryCtx, userId: string) {
  const [owned, memberships] = await Promise.all([
    ctx.db
      .query("trips")
      .withIndex("by_userId_startDate", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("tripMembers")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .collect(),
  ]);
  const ownedIds = new Set(owned.map((t) => t._id));
  const joined = await Promise.all(
    memberships.filter((m) => !ownedIds.has(m.tripId)).map((m) => ctx.db.get("trips", m.tripId)),
  );
  return [...owned, ...joined.filter((t): t is Doc<"trips"> => t !== null)].sort((a, b) =>
    a.startDate.localeCompare(b.startDate),
  );
}

/** The caller's trips (owned and joined), soonest first. `isOwner` tells them apart. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getOptionalUserId(ctx);
    if (!userId) return [];
    return (await myTrips(ctx, userId)).map(({ inviteToken: _invite, ...t }) => ({ ...t, isOwner: t.userId === userId }));
  },
});

/**
 * The next thing to do across the user's trips: the trip under way, or else the
 * soonest upcoming one, that still has open activities. `today` is the caller's
 * local date ("YYYY-MM-DD") so "today" matches where the traveler is.
 */
export const upNext = query({
  args: { today: v.string() },
  handler: async (ctx, { today }): Promise<UpNext | null> => {
    const userId = await getOptionalUserId(ctx);
    if (!userId) return null;
    const trips = await myTrips(ctx, userId);
    for (const trip of trips.filter((t) => t.endDate >= today)) {
      const next = pickUpNext(await loadDetails(ctx, trip), today);
      if (next) return next;
    }
    return null;
  },
});

/** One trip with its days and activities, already sorted, for the Trip Details screen. */
export const get = query({
  args: { tripId: v.id("trips") },
  handler: async (ctx, { tripId }): Promise<TripDetails | null> => {
    const userId = await getOptionalUserId(ctx);
    const trip = await ctx.db.get("trips", tripId);
    const member = trip && userId ? await findMembership(ctx, trip, userId) : null;
    if (!trip || !member) return null;
    const details = await loadDetails(ctx, trip);
    // Members see the itinerary; the share link stays the owner's to hand out.
    return { ...details, myRole: member.role, shareToken: member.role === "owner" ? trip.shareToken : undefined };
  },
});

/** Read-only view of a shared trip. Anyone with the link can see it; nobody can edit it. */
export const getShared = query({
  args: { token: v.string() },
  handler: async (ctx, { token }): Promise<PublicTripDetails | null> => {
    if (token.length < 16) return null;
    const trip = await ctx.db
      .query("trips")
      .withIndex("by_shareToken", (q) => q.eq("shareToken", token))
      .unique();
    if (!trip) return null;
    const { userId: _userId, prompt: _prompt, shareToken: _token, myRole: _role, copiedFromTripId: _from, ...details } =
      await loadDetails(ctx, trip);
    return details;
  },
});

/**
 * "Use this trip": copies a shared itinerary into the caller's own trips,
 * moved to start on `startDate`. The copy is theirs to edit; nothing is checked
 * off and none of the original travelers, photos, notes or bookings come along.
 */
export const copyShared = mutation({
  args: { token: v.string(), startDate: v.string() },
  handler: async (ctx, { token, startDate }) => {
    const userId = await getUserId(ctx);
    const t = translator(await languageOf(ctx, userId));
    if (!isIsoDate(startDate)) throw new Error(t("errors.pickStartDate"));
    const source =
      token.length >= 16
        ? await ctx.db
            .query("trips")
            .withIndex("by_shareToken", (q) => q.eq("shareToken", token))
            .unique()
        : null;
    if (!source) throw new Error(t("errors.shareLinkOff"));
    // A copy counts as planning a trip: the same free-trip and 3-upcoming limits apply.
    const allowance = await tripAllowance(ctx, userId);
    if (allowance.blocked) {
      throw new Error(t(allowance.blocked === "subscribe" ? "errors.subscribeForMore" : "errors.tooManyUpcoming", { max: allowance.maxUpcoming }));
    }
    await countTrip(ctx, userId);
    // Photos and Google place matches come along, so nothing is looked up again.
    return copyTripTree(ctx, source, { userId, startDate });
  },
});

/** Turns on the share link (or returns the existing one's token). */
export const share = mutation({
  args: { tripId: v.id("trips") },
  handler: async (ctx, { tripId }) => {
    const trip = await getOwnedTrip(ctx, tripId);
    if (trip.shareToken) return trip.shareToken;
    const shareToken = newToken();
    await ctx.db.patch("trips", tripId, { shareToken });
    return shareToken;
  },
});

/** Turns the share link off. Old links stop working. */
export const unshare = mutation({
  args: { tripId: v.id("trips") },
  handler: async (ctx, { tripId }) => {
    await getOwnedTrip(ctx, tripId);
    await ctx.db.patch("trips", tripId, { shareToken: undefined });
  },
});

async function loadDetails(ctx: QueryCtx, trip: Doc<"trips">): Promise<TripDetails> {
  const [subTrips, activities] = await Promise.all([
    ctx.db
      .query("subTrips")
      .withIndex("by_tripId_order", (q) => q.eq("tripId", trip._id))
      .collect(),
    ctx.db
      .query("activities")
      .withIndex("by_tripId", (q) => q.eq("tripId", trip._id))
      .collect(),
  ]);

  // The invite and booking-import tokens never leave the backend through this shape
  // (see members.forTrip and bookings.ts); anyone with the share link sees it.
  const { inviteToken: _invite, importToken: _import, ...tripFields } = trip;
  return {
    ...tripFields,
    myRole: "owner",
    subTrips: subTrips.map((subTrip) => ({
      ...subTrip,
      activities: buildTree(activities.filter((a) => a.subTripId === subTrip._id)),
    })),
    // Every activity counts, sub-activities included.
    progress: { completed: activities.filter((a) => a.isCompleted).length, total: activities.length },
  };
}


export const update = mutation({
  args: {
    tripId: v.id("trips"),
    title: v.optional(v.string()),
    destination: v.optional(v.string()),
    description: v.optional(v.string()),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
  },
  handler: async (ctx, { tripId, ...patch }) => {
    await getOwnedTrip(ctx, tripId);
    await ctx.db.patch("trips", tripId, patch);
  },
});

/** Deletes a trip and everything under it. */
export const remove = mutation({
  args: { tripId: v.id("trips") },
  handler: async (ctx, { tripId }) => {
    await getOwnedTrip(ctx, tripId);
    const activities = await ctx.db
      .query("activities")
      .withIndex("by_tripId", (q) => q.eq("tripId", tripId))
      .collect();
    const subTrips = await ctx.db
      .query("subTrips")
      .withIndex("by_tripId_order", (q) => q.eq("tripId", tripId))
      .collect();
    const [members, suggestions, votes, memories, packing, packingRuns, expenses, settlements, notifications] = await Promise.all([
      ctx.db.query("tripMembers").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("suggestions").withIndex("by_tripId_status", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("votes").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("memories").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("packingItems").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("packingRuns").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("expenses").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("settlements").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
      ctx.db.query("notifications").withIndex("by_tripId", (q) => q.eq("tripId", tripId)).collect(),
    ]);
    await Promise.all([
      ...activities.map((a) => ctx.db.delete("activities", a._id)),
      ...subTrips.map((s) => ctx.db.delete("subTrips", s._id)),
      ...(await Promise.all(subTrips.map((s) => ctx.db.query("localPickSnapshots").withIndex("by_subTripId", (q) => q.eq("subTripId", s._id)).collect())))
        .flat()
        .map((snap) => ctx.db.delete("localPickSnapshots", snap._id)),
      ...members.map((m) => ctx.db.delete("tripMembers", m._id)),
      ...suggestions.map((s) => ctx.db.delete("suggestions", s._id)),
      ...votes.map((x) => ctx.db.delete("votes", x._id)),
      ...memories.map((m) => ctx.db.delete("memories", m._id)),
      ...memories.map((m) => ctx.storage.delete(m.storageId)),
      ...packing.map((p) => ctx.db.delete("packingItems", p._id)),
      ...packingRuns.map((r) => ctx.db.delete("packingRuns", r._id)),
      ...expenses.map((e) => ctx.db.delete("expenses", e._id)),
      ...settlements.map((x) => ctx.db.delete("settlements", x._id)),
      ...notifications.map((n) => ctx.db.delete("notifications", n._id)),
    ]);
    await deleteJournal(ctx, tripId);
    await deleteTripChat(ctx, tripId);
    await deleteTripVotes(ctx, tripId);
    await deleteTripBookings(ctx, tripId);
    await deleteTripFares(ctx, tripId);
    await ctx.db.delete("trips", tripId);
  },
});

/** Saves a trip tree produced by `ai.generateTrip`. Internal: only the action calls it. */
export const saveGenerated = internalMutation({
  args: { userId: v.string(), prompt: v.string(), model: v.string(), tree: tripTreeInput },
  handler: (ctx, args) => saveGeneratedTrip(ctx, args),
});

/** Saves an AI-planned trip after checking the plan again. Throws in the user's language. */
export async function saveGeneratedTrip(
  ctx: MutationCtx,
  { userId, prompt, model, tree }: { userId: string; prompt: string; model: string; tree: Infer<typeof tripTreeInput> },
) {
  const allowance = await tripAllowance(ctx, userId);
  if (allowance.blocked) {
    const t = translator(await languageOf(ctx, userId));
    throw new Error(t(allowance.blocked === "subscribe" ? "errors.subscribeForMore" : "errors.tooManyUpcoming", { max: allowance.maxUpcoming }));
  }
  await countTrip(ctx, userId);
  const tripId = await insertTripTree(ctx, { userId, tree, prompt, aiModel: model, isAIGenerated: true });
  // Real photos of each place replace the stock ones in the background.
  await ctx.scheduler.runAfter(0, internal.photos.enrichTrip, { tripId });
  return tripId;
}
