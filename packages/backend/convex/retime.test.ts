/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import { retimeAfterMove } from "./lib/retime";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const stop = (_id: string, startTime?: string, durationMinutes?: number) => ({ _id, startTime, durationMinutes });

test("moving a stop within a day keeps the time slots in place", () => {
  const before = [stop("temple", "08:30"), stop("lunch", "11:30"), stop("museum", "13:30")];
  const after = [before[1]!, before[2]!, before[0]!];
  expect(Object.fromEntries(retimeAfterMove(before, after, "temple", true))).toEqual({ lunch: "08:30", museum: "11:30", temple: "13:30" });
});

test("a day whose times were already out of order, or missing, is left alone", () => {
  const before = [stop("a", "10:00"), stop("b", "09:00"), stop("c", "12:00")];
  expect(retimeAfterMove(before, [before[2]!, before[0]!, before[1]!], "c", true).size).toBe(0);
  const untimed = [stop("a", "10:00"), stop("b"), stop("c", "12:00")];
  expect(retimeAfterMove(untimed, [untimed[1]!, untimed[0]!, untimed[2]!], "b", true).size).toBe(0);
});

test("a stop moved to another day keeps its time when it fits, else starts after the stop before", () => {
  const day = [stop("a", "09:00", 90), stop("b", "14:00")];
  expect(retimeAfterMove(day, [day[0]!, stop("x", "11:00"), day[1]!], "x", false).size).toBe(0);
  expect(Object.fromEntries(retimeAfterMove(day, [day[0]!, stop("x", "18:00"), day[1]!], "x", false))).toEqual({ x: "10:30" });
  expect(Object.fromEntries(retimeAfterMove(day, [stop("x", "10:00", 60), ...day], "x", false))).toEqual({ x: "08:00" });
});

test("moving a stop later through the mutation swaps it into the later slot", async () => {
  const t = convexTest(schema, modules);
  const tripId = await t.mutation(api.seed.demoTrip, {});
  const day = (await t.query(api.trips.get, { tripId }))!.subTrips[0]!;
  const [first, second] = day.activities;
  await t.mutation(api.activities.move, { activityId: first!._id, toSubTripId: day._id, toIndex: 1 });
  const [a, b] = (await t.query(api.trips.get, { tripId }))!.subTrips[0]!.activities;
  expect([a!._id, a!.startTime, b!._id, b!.startTime]).toEqual([second!._id, first!.startTime, first!._id, second!.startTime]);
});
