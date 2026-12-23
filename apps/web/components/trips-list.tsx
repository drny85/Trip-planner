"use client";

import { api } from "@trip/backend/api";
import { useI18n } from "@trip/i18n/react";
import { tripLength } from "@trip/ui";
import { useMutation, useQuery } from "convex/react";
import { motion } from "motion/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { EASE_OUT, useTilt } from "@/lib/motion";
import { SmartImage } from "./smart-image";
import { UpNext } from "./up-next";
import { UnreadChatBadge } from "./trip/trip-chat";
import { ThinkingDots } from "./planning";

export function TripsList() {
  const trips = useQuery(api.trips.list);
  const unreadChat = useQuery(api.chat.unreadByTrip);
  const { t, f } = useI18n();

  return (
    <div className="flex flex-col gap-8">
      <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease: EASE_OUT }} className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm font-semibold uppercase tracking-widest text-primary">{t("trips.eyebrow")}</p>
          <h1 className="mt-1 text-4xl font-extrabold tracking-tight">{t("trips.title")}</h1>
        </div>
        {trips && trips.length > 0 && <DemoButton variant="link" />}
      </motion.div>

      <PlanningNow />
      <UpNext />

      {trips === undefined ? (
        <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <li key={i} className="h-80 animate-pulse rounded-3xl bg-muted" />
          ))}
        </ul>
      ) : trips.length === 0 ? (
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, ease: EASE_OUT, delay: 0.05 }}
          className="flex flex-col items-center gap-4 rounded-3xl border border-dashed border-border bg-card/60 p-12 text-center"
        >
          <motion.span
            animate={{ rotate: [0, -8, 8, 0], y: [0, -6, 0] }}
            transition={{ duration: 4, repeat: Infinity, ease: "easeInOut" }}
            className="text-5xl"
          >
            🧳
          </motion.span>
          <h2 className="text-2xl font-bold">{t("trips.emptyTitle")}</h2>
          <p className="max-w-md text-muted-foreground">{t("trips.emptyBody")}</p>
          <div className="flex flex-wrap justify-center gap-3">
            <Link
              href="/trips/new"
              className="rounded-full bg-primary px-5 py-2.5 font-semibold text-primary-foreground shadow-lg shadow-primary/25 transition active:scale-[0.97]"
            >
              ✨ {t("nav.planWithAI")}
            </Link>
            <DemoButton variant="button" />
          </div>
        </motion.div>
      ) : (
        <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {trips.map((trip, i) => (
            <motion.li
              key={trip._id}
              layout
              initial={{ opacity: 0, y: 40, scale: 0.94 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{ duration: 0.6, ease: EASE_OUT, delay: Math.min(i, 8) * 0.07 + 0.1 }}
            >
              <TiltLink
                href={`/trips/${trip._id}`}
                className="group relative block h-80 overflow-hidden rounded-3xl shadow-sm ring-1 ring-border transition-shadow duration-300 hover:shadow-2xl"
              >
                <SmartImage
                  src={trip.imageUrl}
                  seed={trip.destination}
                  emoji="🌍"
                  className="absolute inset-0"
                  imgClassName="transition-transform duration-700 ease-out group-hover:scale-110"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent" />
                <div className="absolute left-4 right-4 top-4 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2">
                    <span className="rounded-full bg-white/20 px-2.5 py-1 text-xs font-semibold text-white backdrop-blur-md">
                      {t("time.days", { count: tripLength(trip.startDate, trip.endDate) })}
                    </span>
                    <UnreadChatBadge count={unreadChat?.[trip._id]} />
                  </span>
                  {!trip.isOwner ? (
                    <span className="rounded-full bg-white/20 px-2.5 py-1 text-xs font-semibold text-white backdrop-blur-md">👥 {t("trips.joined")}</span>
                  ) : (
                    trip.isAIGenerated && (
                      <span className="rounded-full bg-white/20 px-2.5 py-1 text-xs font-semibold text-white backdrop-blur-md">✨ {t("trips.ai")}</span>
                    )
                  )}
                </div>
                <div className="absolute inset-x-0 bottom-0 p-5 text-white">
                  <p className="text-sm text-white/80">{f.dateRange(trip.startDate, trip.endDate)}</p>
                  <h2 className="mt-0.5 truncate text-2xl font-bold">{trip.title}</h2>
                  <p className="flex items-center justify-between text-sm text-white/85">
                    <span className="truncate">📍 {trip.destination}</span>
                    <span className="translate-x-[-6px] opacity-0 transition duration-300 group-hover:translate-x-0 group-hover:opacity-100">→</span>
                  </p>
                </div>
              </TiltLink>
            </motion.li>
          ))}
          <motion.li initial={{ opacity: 0, y: 40 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease: EASE_OUT, delay: Math.min(trips.length, 8) * 0.07 + 0.1 }}>
            <Link
              href="/trips/new"
              className="group grid h-80 place-items-center rounded-3xl border-2 border-dashed border-border text-muted-foreground transition hover:border-primary hover:text-primary"
            >
              <span className="flex flex-col items-center gap-2 font-semibold">
                <span className="grid h-12 w-12 place-items-center rounded-full bg-muted text-2xl transition-transform group-hover:rotate-90">+</span>
                {t("trips.planNew")}
              </span>
            </Link>
          </motion.li>
        </ul>
      )}
    </div>
  );
}

const MotionLink = motion.create(Link);

/** A trip card link that tilts toward the pointer. */
function TiltLink({ href, className, children }: { href: string; className: string; children: React.ReactNode }) {
  const tilt = useTilt<HTMLAnchorElement>(8);
  return (
    <MotionLink href={href} className={className} {...tilt}>
      {children}
    </MotionLink>
  );
}

function DemoButton({ variant }: { variant: "button" | "link" }) {
  const seed = useMutation(api.seed.demoTrip);
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const { t } = useI18n();

  const load = async () => {
    setLoading(true);
    try {
      const tripId = await seed();
      router.push(`/trips/${tripId}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <button
      onClick={load}
      disabled={loading}
      className={
        variant === "button"
          ? "rounded-full border border-border bg-card px-5 py-2.5 font-semibold transition hover:bg-muted active:scale-[0.97] disabled:opacity-50"
          : "text-sm font-semibold text-primary hover:underline disabled:opacity-50"
      }
    >
      {loading ? t("common.loading") : t("trips.loadDemo")}
    </button>
  );
}

/**
 * Trips the AI is still planning. Planning runs on the server, so someone who
 * closed the planning page sees it here until the trip card replaces it.
 */
function PlanningNow() {
  const jobs = useQuery(api.planning.active);
  const { t } = useI18n();
  if (!jobs?.length) return null;
  return (
    <ul className="flex flex-col gap-3">
      {jobs.map((job) => (
        <motion.li
          key={job.jobId}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4, ease: EASE_OUT }}
          role="status"
          className="flex items-center gap-4 rounded-3xl border border-primary/30 bg-primary/10 p-5"
        >
          <span aria-hidden className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-primary/15 text-2xl">
            ✈️
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-bold">{t("planning.card", { destination: job.destination })}</p>
            <p className="text-sm text-muted-foreground">{t("planning.cardBody")}</p>
          </div>
          <ThinkingDots className="bg-primary" />
        </motion.li>
      ))}
    </ul>
  );
}
