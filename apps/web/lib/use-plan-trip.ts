"use client";

import { api } from "@trip/backend/api";
import type { Id } from "@trip/backend/dataModel";
import { useI18n } from "@trip/i18n/react";
import { useMutation, useQuery } from "convex/react";
import { useEffect, useRef, useState } from "react";

type PlanArgs = (typeof api.planning.start)["_args"];

/** Convex wraps server errors as "[CONVEX M(planning:start)] ... Uncaught Error: <message>". */
export function cleanConvexError(message: string) {
  return message.match(/Uncaught Error: (.*?)(\n|$)/)?.[1] ?? message;
}

/**
 * Plans a trip in the background (planning.start) and follows the job until the
 * trip is saved. The work runs on the server, so closing the tab, a sleeping laptop
 * or a dropped connection no longer loses it: when the page reconnects the query
 * catches up and `onDone` runs with the new trip. (Same as the mobile app's hook.)
 */
export function usePlanTrip(onDone: (tripId: Id<"trips">) => void) {
  const { t } = useI18n();
  const start = useMutation(api.planning.start);
  const [jobId, setJobId] = useState<Id<"planningJobs"> | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const job = useQuery(api.planning.get, jobId ? { jobId } : "skip");
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  const opened = useRef<Id<"planningJobs"> | null>(null);

  useEffect(() => {
    if (!jobId || job?.status !== "done" || !job.tripId || opened.current === jobId) return;
    opened.current = jobId;
    done.current(job.tripId);
  }, [job, jobId]);

  const failed = job?.status === "failed";

  const plan = async (args: PlanArgs) => {
    setStartError(null);
    setJobId(null);
    setStarting(true);
    try {
      setJobId(await start(args));
    } catch (e) {
      setStartError(e instanceof Error ? cleanConvexError(e.message) : t("common.somethingWrong"));
    } finally {
      setStarting(false);
    }
  };

  return {
    plan,
    planning: starting || (jobId !== null && !failed),
    /** When the server started the job, so the waiting screen's clock survives a remount. */
    startedAt: job?.startedAt,
    error: failed ? (job.error ?? t("common.somethingWrong")) : startError,
  };
}
