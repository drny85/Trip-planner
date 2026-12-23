import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { checkPlanRequest, PLAN_BUDGET_MS, PlanError } from "./ai";
import { tripAllowance } from "./lib/billing";
import { getOptionalUserId, getUserId } from "./lib/auth";
import { defaultLocale, isLocale, translator } from "@trip/i18n";
import { planRequest, tripTreeInput } from "./lib/validators";
import { saveGeneratedTrip } from "./trips";

/**
 * Planning a trip with AI runs in the background: `start` queues the work and
 * returns at once, and the apps watch the job with `get`. A model can take a few
 * minutes, and a phone that locks, switches apps or drops signal in that time
 * used to lose the answer and keep showing "planning" forever. Now the trip is
 * saved either way and the apps pick up the result when they reconnect.
 */

/** After this long a job that hasn't finished is marked as timed out. Past the 10-minute action limit. */
export const PLAN_EXPIRE_MS = 10 * 60 * 1000 + 30 * 1000;

const localeOf = (language?: string) => (isLocale(language) ? language : defaultLocale);

/** Queues a trip to plan. Returns the job to watch. */
export const start = mutation({
  args: planRequest.fields,
  handler: async (ctx, request) => {
    const userId = await getUserId(ctx);
    try {
      checkPlanRequest(request);
    } catch (error) {
      // Mutations reject with the message as is, so the apps can show it.
      throw new Error(error instanceof PlanError ? error.message : String(error));
    }
    const t = translator(localeOf(request.language));
    const allowance = await tripAllowance(ctx, userId);
    if (allowance.blocked) throw new Error(t(allowance.blocked === "subscribe" ? "errors.subscribeForMore" : "errors.tooManyUpcoming", { max: allowance.maxUpcoming }));

    const now = Date.now();
    const running = await ctx.db
      .query("planningJobs")
      .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", "running"))
      .collect();
    // A double tap, or the same request sent again after reconnecting: keep the one under way.
    const same = running.find((job) => job.request.prompt.trim() === request.prompt.trim() && now - job.startedAt < PLAN_EXPIRE_MS);
    if (same) return same._id;

    // Old finished jobs are only needed until the app has seen them.
    for (const status of ["done", "failed"] as const) {
      const old = await ctx.db
        .query("planningJobs")
        .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", status))
        .collect();
      for (const job of old) if (now - job.startedAt > 24 * 60 * 60 * 1000) await ctx.db.delete("planningJobs", job._id);
    }

    const jobId = await ctx.db.insert("planningJobs", { userId, status: "running", request, startedAt: now });
    await ctx.scheduler.runAfter(0, internal.ai.runPlanningJob, { jobId });
    await ctx.scheduler.runAfter(PLAN_EXPIRE_MS, internal.planning.expire, { jobId });
    return jobId;
  },
});

/** A planning job of the caller's: running, done (with the trip) or failed (with why). */
export const get = query({
  args: { jobId: v.id("planningJobs") },
  handler: async (ctx, { jobId }) => {
    const userId = await getOptionalUserId(ctx);
    const job = await ctx.db.get("planningJobs", jobId);
    if (!job || job.userId !== userId) return null;
    return { status: job.status, tripId: job.tripId ?? null, error: job.error ?? null, startedAt: job.startedAt, budgetMs: PLAN_BUDGET_MS };
  },
});

/** Trips the caller is planning right now, for a "planning…" card on My trips. */
export const active = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getOptionalUserId(ctx);
    if (!userId) return [];
    const jobs = await ctx.db
      .query("planningJobs")
      .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", "running"))
      .collect();
    return jobs.map((job) => ({
      jobId: job._id,
      startedAt: job.startedAt,
      destination: job.request.preferences?.destination.trim() || job.request.prompt.trim().slice(0, 80),
    }));
  },
});

export const jobForRun = internalQuery({
  args: { jobId: v.id("planningJobs") },
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get("planningJobs", jobId);
    return job?.status === "running" ? job : null;
  },
});

/** Saves the planned trip, unless the job already timed out (the traveler was told it failed). */
export const complete = internalMutation({
  args: { jobId: v.id("planningJobs"), prompt: v.string(), model: v.string(), tree: tripTreeInput },
  handler: async (ctx, { jobId, prompt, model, tree }) => {
    const job = await ctx.db.get("planningJobs", jobId);
    if (job?.status !== "running") return null;
    // The plan may have filled up while this one was being written (another trip saved
    // meanwhile). Checked before any write; anything thrown below rolls the whole
    // mutation back and the action marks the job failed.
    const allowance = await tripAllowance(ctx, job.userId);
    if (allowance.blocked) {
      const t = translator(localeOf(job.request.language));
      const error = t(allowance.blocked === "subscribe" ? "errors.subscribeForMore" : "errors.tooManyUpcoming", { max: allowance.maxUpcoming });
      await ctx.db.patch("planningJobs", jobId, { status: "failed", error, finishedAt: Date.now() });
      return null;
    }
    const tripId = await saveGeneratedTrip(ctx, { userId: job.userId, prompt, model, tree });
    await ctx.db.patch("planningJobs", jobId, { status: "done", tripId, finishedAt: Date.now() });
    // A push for whoever locked the phone or left the app while waiting. The app
    // hides it when it's open (it opens the trip itself).
    const tokens = await ctx.db
      .query("pushTokens")
      .withIndex("by_userId", (q) => q.eq("userId", job.userId))
      .collect();
    if (tokens.length > 0) {
      const t = translator(localeOf(job.request.language));
      await ctx.scheduler.runAfter(0, internal.push.send, {
        tokens: tokens.map((row) => row.token),
        title: tree.title,
        body: t("planning.ready"),
        data: { tripId, screen: "planned" },
      });
    }
    return tripId;
  },
});

export const fail = internalMutation({
  args: { jobId: v.id("planningJobs"), error: v.string() },
  handler: async (ctx, { jobId, error }) => {
    const job = await ctx.db.get("planningJobs", jobId);
    if (job?.status !== "running") return;
    await ctx.db.patch("planningJobs", jobId, { status: "failed", error, finishedAt: Date.now() });
  },
});

/** Safety net for an action that was stopped before it could report back. */
export const expire = internalMutation({
  args: { jobId: v.id("planningJobs") },
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get("planningJobs", jobId);
    if (job?.status !== "running") return;
    const t = translator(localeOf(job.request.language));
    await ctx.db.patch("planningJobs", jobId, { status: "failed", error: t("errors.planTimeout"), finishedAt: Date.now() });
  },
});
