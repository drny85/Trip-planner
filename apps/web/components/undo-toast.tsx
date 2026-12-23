"use client";

import { api } from "@trip/backend/api";
import type { Id } from "@trip/backend/dataModel";
import { optimisticRemove, optimisticSetCompleted } from "@trip/backend/optimistic";
import { useI18n } from "@trip/i18n/react";
import { useMutation, useQuery } from "convex/react";
import { AnimatePresence, motion } from "motion/react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { EASE_OUT } from "@/lib/motion";

/**
 * "Marked done · Undo" toast. Checking something off happens right away; for a
 * few seconds the toast offers Undo, with a bar that runs down the time left.
 */
const UNDO_MS = 6000;

type Toast = { id: number; message: string; onUndo: () => void; icon: "done" | "deleted" };
type Show = (message: string, onUndo: () => void, icon?: Toast["icon"]) => void;
const UndoContext = createContext<Show>(() => {});

/** Activities deleted in the last few seconds: hidden now, removed for real once Undo runs out. */
type PendingRemoves = { hidden: ReadonlySet<string>; removeLater: (activity: { _id: Id<"activities">; title: string }, message: string) => void };
const RemoveContext = createContext<PendingRemoves>({ hidden: new Set(), removeLater: () => {} });

export function UndoToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<Toast | null>(null);
  const { t } = useI18n();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const show = useCallback<Show>((message, onUndo, icon = "done") => {
    if (timer.current) clearTimeout(timer.current);
    const id = Date.now();
    setToast({ id, message, onUndo, icon });
    timer.current = setTimeout(() => setToast((cur) => (cur?.id === id ? null : cur)), UNDO_MS);
  }, []);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  // Delete with Undo instead of a confirm dialog: the stop disappears at once and
  // is only removed on the server when the Undo time runs out (or the page closes).
  const remove = useMutation(api.activities.remove).withOptimisticUpdate(optimisticRemove);
  // A new function each render: kept in a ref so `commit` (and the page-close flush) stay stable.
  const removeRef = useRef(remove);
  useEffect(() => {
    removeRef.current = remove;
  });
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const pending = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const commit = useCallback(
    (id: Id<"activities">) => {
      const handle = pending.current.get(id);
      if (handle === undefined) return;
      clearTimeout(handle);
      pending.current.delete(id);
      removeRef.current({ activityId: id })
        .catch(() => undefined)
        .finally(() =>
          setHidden((cur) => {
            const next = new Set(cur);
            next.delete(id);
            return next;
          }),
        );
    },
    [],
  );
  const removeLater = useCallback<PendingRemoves["removeLater"]>(
    (activity, message) => {
      setHidden((cur) => new Set(cur).add(activity._id));
      pending.current.set(activity._id, setTimeout(() => commit(activity._id), UNDO_MS));
      show(
        message,
        () => {
          clearTimeout(pending.current.get(activity._id));
          pending.current.delete(activity._id);
          setHidden((cur) => {
            const next = new Set(cur);
            next.delete(activity._id);
            return next;
          });
        },
        "deleted",
      );
    },
    [commit, show],
  );
  useEffect(() => {
    const flush = () => [...pending.current.keys()].forEach((id) => commit(id as Id<"activities">));
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [commit]);
  const removes = useMemo(() => ({ hidden, removeLater }), [hidden, removeLater]);

  return (
    <RemoveContext.Provider value={removes}>
    <UndoContext.Provider value={show}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center px-4" role="status" aria-live="polite">
        <AnimatePresence>
          {toast && (
            <motion.div
              key={toast.id}
              initial={{ opacity: 0, y: 16, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, transition: { duration: 0.15, ease: EASE_OUT } }}
              transition={{ type: "spring", duration: 0.3, bounce: 0.1 }}
              className="pointer-events-auto w-full max-w-sm overflow-hidden rounded-2xl bg-foreground text-background shadow-lg"
            >
              <div className="flex items-center gap-3 py-2.5 pl-4 pr-2">
                {toast.icon === "deleted" ? (
                  <span className="grid size-6 shrink-0 place-items-center rounded-full bg-background/20 text-xs">🗑</span>
                ) : (
                  <span className="grid size-6 shrink-0 place-items-center rounded-full bg-success text-xs font-bold text-white">✓</span>
                )}
                <p className="line-clamp-2 flex-1 text-sm font-semibold">{toast.message}</p>
                <button
                  type="button"
                  onClick={() => {
                    toast.onUndo();
                    setToast(null);
                  }}
                  className="rounded-full bg-background/15 px-4 py-1.5 text-sm font-bold transition-transform active:scale-[0.97] hover:bg-background/25"
                >
                  {t("common.undo")}
                </button>
              </div>
              <motion.div
                className="h-1 origin-left bg-success"
                initial={{ scaleX: 1 }}
                animate={{ scaleX: 0 }}
                transition={{ duration: UNDO_MS / 1000, ease: "linear" }}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </UndoContext.Provider>
    </RemoveContext.Provider>
  );
}

/** Deleted activities still inside their Undo time, and the delete-with-Undo action. */
export const usePendingRemoves = () => useContext(RemoveContext);

/** Toggles done with the optimistic update, and offers Undo after marking something done. */
export function useToggleDone() {
  const setCompleted = useMutation(api.activities.setCompleted).withOptimisticUpdate(optimisticSetCompleted);
  const restore = useMutation(api.activities.restoreCompleted);
  const show = useContext(UndoContext);
  const router = useRouter();
  const locked = useQuery(api.billing.lockedTrips, {});
  const { t } = useI18n();
  // Explained here, before the server is asked, so a locked trip never shows a refused request.
  const explainLock = useCallback(
    (isOwner: boolean) => {
      if (!isOwner) return window.alert(t("errors.organizerMustSubscribe"));
      if (window.confirm(`${t("errors.subscribeToStart")}\n\n${t("billing.lockedBody")}`)) router.push("/pricing");
    },
    [router, t],
  );
  return useCallback(
    async (activity: { _id: Id<"activities">; tripId: Id<"trips">; title: string }, isCompleted: boolean) => {
      const lock = locked?.find((l) => l.tripId === activity.tripId);
      if (lock) return explainLock(lock.isOwner);
      let changed: Id<"activities">[];
      try {
        changed = await setCompleted({ activityId: activity._id, isCompleted });
      } catch (e) {
        // The optimistic check rolls back on its own; say why instead of an unhandled error.
        const message = serverMessage(e) ?? t("common.somethingWrong");
        if (message === t("errors.subscribeToStart")) explainLock(true);
        else window.alert(message);
        return;
      }
      if (isCompleted && changed.length > 0) {
        const steps = changed.length - 1;
        show(steps > 0 ? t("undo.doneWithSteps", { title: activity.title, count: steps }) : t("undo.done", { title: activity.title }), () => void restore({ activityIds: changed, isCompleted: false }));
      }
    },
    [locked, explainLock, setCompleted, restore, show, t],
  );
}

/** The readable part of a Convex error ("Uncaught Error: …"). */
function serverMessage(e: unknown) {
  if (!(e instanceof Error)) return undefined;
  return e.message.match(/Uncaught Error: (.*?)(\n|$)/)?.[1] ?? undefined;
}
