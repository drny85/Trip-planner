/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { PLAN_BUDGET_MS, planTripTree } from "./ai";
import { tokyoAdventure } from "./lib/fakeData";
import type { GeneratedTrip } from "./lib/tripSchema";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const fakeTrip: GeneratedTrip = {
  title: "Lisbon Long Weekend",
  destination: "Lisbon, Portugal",
  description: "Trams and tiles.",
  startDate: "2027-05-07",
  endDate: "2027-05-07",
  currency: "EUR",
  subTrips: [
    {
      title: "Day 1",
      dayNumber: 1,
      date: "2027-05-07",
      location: "Lisbon",
      activities: [
        { title: "Ride Tram 28", description: "Classic tram.", address: "Praça Martim Moniz, Lisboa", category: "transport", startTime: "09:00", durationMinutes: 45 },
      ],
    },
  ],
};

const message = (stopReason = "end_turn", model = "claude-haiku-5-5") =>
  new Response(
    JSON.stringify({
      id: "msg_test",
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: JSON.stringify(fakeTrip) }],
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

type Reply = (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;
let models: string[] = [];
const replyWith = (...replies: Reply[]) => {
  models = [];
  let call = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      models.push(String(body.model));
      const reply = replies[Math.min(call++, replies.length - 1)]!;
      return reply(body, init?.signal);
    }),
  );
};

/** Runs the queued planning action (not the 10-minute expiry, which would win the race under fake timers). */
async function runPlanning(t: { finishInProgressScheduledFunctions: () => Promise<void> }) {
  vi.advanceTimersByTime(1);
  await t.finishInProgressScheduledFunctions();
}

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  for (const name of ["AI_GATEWAY_API_KEY", "AI_MODEL", "AI_MODEL_SIMPLE", "AI_MODEL_STANDARD", "AI_MODEL_COMPLEX"]) vi.stubEnv(name, "");
  replyWith(() => message());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("start returns at once, plans in the background and hands back the trip", async () => {
  vi.useFakeTimers();
  const t = convexTest(schema, modules).withIdentity({ subject: "user_ana" });
  const jobId = await t.mutation(api.planning.start, { prompt: "2 days in Lisbon" });
  expect(await t.query(api.planning.get, { jobId })).toMatchObject({ status: "running", tripId: null });
  expect(await t.query(api.planning.active, {})).toEqual([expect.objectContaining({ jobId, destination: "2 days in Lisbon" })]);

  await runPlanning(t);

  const job = await t.query(api.planning.get, { jobId });
  expect(job).toMatchObject({ status: "done", error: null });
  expect(await t.query(api.trips.get, { tripId: job!.tripId! })).toMatchObject({ title: "Lisbon Long Weekend", isAIGenerated: true });
  expect(await t.query(api.planning.active, {})).toEqual([]);
});

test("the same request sent twice runs once", async () => {
  vi.useFakeTimers(); // keeps the queued action from running
  const t = convexTest(schema, modules).withIdentity({ subject: "user_ana" });
  const first = await t.mutation(api.planning.start, { prompt: "2 days in Lisbon" });
  expect(await t.mutation(api.planning.start, { prompt: " 2 days in Lisbon " })).toBe(first);
  expect(await t.mutation(api.planning.start, { prompt: "3 days in Porto" })).not.toBe(first);
});

test("start rejects a bad request in the app language without queueing anything", async () => {
  const t = convexTest(schema, modules).withIdentity({ subject: "user_ana" });
  await expect(t.mutation(api.planning.start, { prompt: "x", language: "es" })).rejects.toThrow("Describe el viaje que quieres");
  expect(await t.query(api.planning.active, {})).toEqual([]);
});

test("a model failure ends the job with a message instead of leaving it running", async () => {
  vi.useFakeTimers();
  replyWith(() => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad" } }), { status: 400 }));
  const t = convexTest(schema, modules).withIdentity({ subject: "user_ana" });
  const jobId = await t.mutation(api.planning.start, { prompt: "2 days in Lisbon", language: "fr" });
  await runPlanning(t);
  expect(await t.query(api.planning.get, { jobId })).toMatchObject({ status: "failed", error: "Un problème est survenu pendant la planification. Réessaie." });
  // Each tier's model was tried once before giving up.
  expect(models).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
});

test("a job that never reports back is marked as timed out, and a late result isn't saved", async () => {
  vi.useFakeTimers(); // keeps the queued action from running
  const t = convexTest(schema, modules).withIdentity({ subject: "user_ana" });
  const jobId = await t.mutation(api.planning.start, { prompt: "2 days in Lisbon" });
  await t.mutation(internal.planning.expire, { jobId });
  expect(await t.query(api.planning.get, { jobId })).toMatchObject({ status: "failed", error: expect.stringContaining("took too long") });
  expect(await t.mutation(internal.planning.complete, { jobId, prompt: "2 days in Lisbon", model: "m", tree: tokyoAdventure })).toBeNull();
  expect(await t.query(api.trips.list, {})).toHaveLength(0);
});

test("a stalled model is cut off at the planning deadline", async () => {
  replyWith(
    (_body, signal) =>
      new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
  );
  // Started almost the whole budget ago: the one call left gets about a second.
  const started = Date.now() - PLAN_BUDGET_MS + 10;
  await expect(planTripTree({ prompt: "2 days in Lisbon" }, started)).rejects.toThrow("took too long");
  expect(models).toEqual(["claude-haiku-5-5"]);
});

test("a cut-off answer isn't retried on a tier with no more room", async () => {
  replyWith(() => message("max_tokens", "claude-sonnet-5-5"));
  // Five days routes to the standard tier, which has as much room as the top one.
  await expect(planTripTree({ prompt: "5 days in Lisbon and Sintra" })).rejects.toThrow("too long to generate");
  expect(models).toEqual(["claude-sonnet-5-5"]);
});

test("a finished trip sends a push that opens it", async () => {
  vi.useFakeTimers(); // keeps the queued action from running
  const t = convexTest(schema, modules).withIdentity({ subject: "user_ana" });
  await t.run((ctx) => ctx.db.insert("pushTokens", { userId: "user_ana", token: "ExponentPushToken[ana]" }));
  const jobId = await t.mutation(api.planning.start, { prompt: "2 days in Tokyo", language: "es" });
  const tripId = await t.mutation(internal.planning.complete, { jobId, prompt: "2 days in Tokyo", model: "m", tree: tokyoAdventure });
  const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
  const push = scheduled.find((f) => f.name.includes("push"));
  expect(push?.args[0]).toMatchObject({ tokens: ["ExponentPushToken[ana]"], body: "Tu viaje está listo. Toca para abrirlo.", data: { tripId, screen: "planned" } });
});

test("a plan that filled up while planning fails the job without saving anything", async () => {
  vi.useFakeTimers(); // keeps the queued action from running
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", "https://example.clerk.accounts.dev");
  const t = convexTest(schema, modules);
  const ana = t.withIdentity({ subject: "user_ana" });
  const jobId = await ana.mutation(api.planning.start, { prompt: "2 days in Tokyo" });
  // Meanwhile the free trip got used up elsewhere.
  await t.run((ctx) => ctx.db.insert("billing", { userId: "user_ana", tripsCreated: 1, subscribed: false }));
  expect(await t.mutation(internal.planning.complete, { jobId, prompt: "2 days in Tokyo", model: "m", tree: tokyoAdventure })).toBeNull();
  expect(await ana.query(api.planning.get, { jobId })).toMatchObject({ status: "failed", error: expect.stringContaining("Subscribe") });
  expect(await t.run((ctx) => ctx.db.query("trips").collect())).toHaveLength(0);
});
