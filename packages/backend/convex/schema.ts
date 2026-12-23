import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { flightAlerted, flightSnapshot } from "./lib/alerts";
import { fareInsights, fareOffer, flexCell } from "./lib/fares";
import { bookingFields, bookingObject, placementObject } from "./lib/bookings";
import { activityCategory, activityFields, packingCategory, planRequest, splitMode, tripWeather } from "./lib/validators";

export default defineSchema({
  /** One row per Clerk user. `clerkId` is the JWT `subject`. */
  users: defineTable({
    clerkId: v.string(),
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    /** App language ("en", "es", …), so notifications reach them in it. */
    language: v.optional(v.string()),
    /** ISO 4217 code of where they travel from, e.g. "USD". Guessed from the device, can be changed. */
    homeCurrency: v.optional(v.string()),
    /** IATA code of the airport they usually fly from, e.g. "SFO". Remembered from the fare watch form. */
    homeAirport: v.optional(v.string()),
  }).index("by_clerkId", ["clerkId"]),

  /** Clerk Billing state per user (see lib/billing.ts), kept in sync by billing.refresh and the Clerk webhook. */
  billing: defineTable({
    userId: v.string(),
    /** Trips planned so far, including deleted ones. */
    tripsCreated: v.number(),
    subscribed: v.boolean(),
    /** When the paid period ends (ms). Set when they cancel, so access lasts until then. */
    periodEnd: v.optional(v.number()),
    checkedAt: v.optional(v.number()),
  }).index("by_userId", ["userId"]),

  trips: defineTable({
    /** Clerk user id (identity.subject), or the demo user before auth is wired. */
    userId: v.string(),
    title: v.string(),
    destination: v.string(),
    description: v.optional(v.string()),
    /** ISO dates "YYYY-MM-DD"; strings sort and compare correctly. */
    startDate: v.string(),
    endDate: v.string(),
    imageUrl: v.string(),
    /** The destination's local currency (ISO 4217), e.g. "JPY". */
    currency: v.optional(v.string()),
    /**
     * The one currency shared-cost balances are kept in. Set when the first expense is
     * added (the organizer's home currency), and the organizer can change it.
     */
    groupCurrency: v.optional(v.string()),
    isAIGenerated: v.boolean(),
    /** The prompt used for AI generation, kept so a trip can be regenerated. */
    prompt: v.optional(v.string()),
    /** Model that generated the trip (picked per request by lib/modelRouter.ts). */
    aiModel: v.optional(v.string()),
    /** Random token for the read-only share link. Absent means the trip is private. */
    /** IANA time zone of the destination ("America/Santo_Domingo"), found once by timeZones.detect. */
    timeZone: v.optional(v.string()),
    shareToken: v.optional(v.string()),
    /** Random token for the "join this trip" link. Absent means invites are off. */
    inviteToken: v.optional(v.string()),
    /** Random token in the trip's "forward bookings here" email address. Absent means it's off. */
    importToken: v.optional(v.string()),
    /** The shared trip this one was copied from with "Use this trip". */
    copiedFromTripId: v.optional(v.id("trips")),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_startDate", ["userId", "startDate"])
    .index("by_shareToken", ["shareToken"])
    .index("by_inviteToken", ["inviteToken"])
    .index("by_importToken", ["importToken"]),

  /**
   * One confirmation a traveler pasted, uploaded or forwarded. AI reads it in the
   * background (`processing`), then the bookings it found wait for review
   * (`ready`) until the traveler adds them to the itinerary (`applied`).
   */
  bookingImports: defineTable({
    tripId: v.id("trips"),
    /** Who it belongs to: the traveler who pasted or uploaded it, or the trip owner for a forwarded email. */
    userId: v.string(),
    source: v.union(v.literal("text"), v.literal("file"), v.literal("email")),
    /** The pasted or forwarded text. Cleared once the import is resolved. */
    text: v.optional(v.string()),
    /** The uploaded PDF or screenshot. Deleted once it has been read. */
    storageId: v.optional(v.id("_storage")),
    fileName: v.optional(v.string()),
    /** A forwarded email's subject and sender, to recognize it in the list. */
    subject: v.optional(v.string()),
    from: v.optional(v.string()),
    status: v.union(v.literal("processing"), v.literal("ready"), v.literal("failed"), v.literal("applied"), v.literal("dismissed")),
    error: v.optional(v.string()),
    proposals: v.optional(v.array(v.object({ booking: bookingObject, placement: placementObject }))),
    aiModel: v.optional(v.string()),
    /** App language of the person reviewing it: titles and messages are written in it. */
    language: v.optional(v.string()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_tripId_userId", ["tripId", "userId"]),

  /** A confirmed reservation on a trip, linked to the itinerary activity it shows on. */
  bookings: defineTable({
    tripId: v.id("trips"),
    activityId: v.optional(v.id("activities")),
    importId: v.optional(v.id("bookingImports")),
    addedBy: v.string(),
    ...bookingFields,
  })
    .index("by_tripId", ["tripId"])
    .index("by_activityId", ["activityId"]),

  /**
   * A flight or hotel booking whose price we check once a day (see alerts.ts).
   * Everyone on the trip hears when it drops below what was paid, or below the
   * last price we told them about.
   */
  priceWatches: defineTable({
    tripId: v.id("trips"),
    bookingId: v.id("bookings"),
    kind: v.union(v.literal("flight"), v.literal("hotel")),
    createdBy: v.string(),
    /** Flights: airport codes and the flight number we look for in the results. */
    from: v.optional(v.string()),
    to: v.optional(v.string()),
    flightNumber: v.optional(v.string()),
    /** Hotels: Google's id for the property, once we've found it. */
    propertyToken: v.optional(v.string()),
    adults: v.number(),
    currency: v.string(),
    /** All prices are the whole booking, in cents of `currency`. */
    paidCents: v.optional(v.number()),
    firstCents: v.optional(v.number()),
    lastCents: v.optional(v.number()),
    lowestCents: v.optional(v.number()),
    alertedCents: v.optional(v.number()),
    /** The last price was our exact flight or hotel, not the cheapest on the route. */
    matched: v.optional(v.boolean()),
    history: v.array(v.object({ at: v.number(), cents: v.number() })),
    checks: v.number(),
    lastCheckedAt: v.optional(v.number()),
    /** Why the last check found nothing ("noResults") or failed ("failed"). */
    error: v.optional(v.string()),
    /** "ended" once the date has passed. */
    status: v.union(v.literal("active"), v.literal("ended")),
  })
    .index("by_tripId", ["tripId"])
    .index("by_bookingId", ["bookingId"])
    .index("by_status_lastCheckedAt", ["status", "lastCheckedAt"]),

  /**
   * Live status for a flight booking with a flight number, checked more often as
   * departure nears. Everyone on the trip hears about delays, gate changes and
   * cancellations.
   */
  flightTracks: defineTable({
    tripId: v.id("trips"),
    bookingId: v.id("bookings"),
    flightNumber: v.string(),
    /** Local departure date and time from the booking. */
    date: v.string(),
    time: v.optional(v.string()),
    from: v.optional(v.string()),
    /** Turned off by someone on the trip: no checks, no alerts. */
    muted: v.boolean(),
    /** Absent once the flight has left, was canceled, or is muted. */
    nextCheckAt: v.optional(v.number()),
    lastCheckedAt: v.optional(v.number()),
    checks: v.number(),
    snapshot: v.optional(flightSnapshot),
    alerted: flightAlerted,
    error: v.optional(v.string()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_bookingId", ["bookingId"])
    .index("by_nextCheckAt", ["nextCheckAt"]),

  /**
   * A traveler who hasn't booked a flight yet watching fares for the trip's dates
   * from their home airport (see fares.ts). One per traveler per trip, checked
   * once a day; only that traveler hears about drops. "booked" once they add
   * their flight, when live tracking (flightTracks) takes over.
   */
  fareWatches: defineTable({
    tripId: v.id("trips"),
    userId: v.string(),
    from: v.string(),
    to: v.string(),
    outboundDate: v.string(),
    /** Absent for one-way. */
    returnDate: v.optional(v.string()),
    adults: v.number(),
    currency: v.string(),
    /** Alert me once it's at or below this, in cents of `currency`. */
    targetCents: v.optional(v.number()),
    /** All prices are the cheapest fare for everyone (round trip when there's a return), in cents. */
    firstCents: v.optional(v.number()),
    lastCents: v.optional(v.number()),
    lowestCents: v.optional(v.number()),
    alertedCents: v.optional(v.number()),
    history: v.array(v.object({ at: v.number(), cents: v.number() })),
    insights: v.optional(fareInsights),
    offers: v.array(fareOffer),
    /** The ±3 day grid, checked on request. */
    flex: v.optional(v.object({ checkedAt: v.number(), outboundDate: v.string(), cells: v.array(flexCell) })),
    flexStatus: v.optional(v.union(v.literal("checking"), v.literal("failed"))),
    googleUrl: v.optional(v.string()),
    /** When they last tapped "Book", so the apps can ask whether they booked. */
    bookStartedAt: v.optional(v.number()),
    checks: v.number(),
    lastCheckedAt: v.optional(v.number()),
    error: v.optional(v.string()),
    status: v.union(v.literal("active"), v.literal("booked"), v.literal("ended")),
    /** Where the last price came from: Travelpayouts' cached fares, a live Google Flights check, or demo data. */
    source: v.optional(v.union(v.literal("travelpayouts"), v.literal("google"), v.literal("demo"))),
    /** The last live Google Flights check, run when they tap Book (SerpApi has a small budget). */
    liveCheckedAt: v.optional(v.number()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_tripId_userId", ["tripId", "userId"])
    .index("by_status_lastCheckedAt", ["status", "lastCheckedAt"])
    .index("by_liveCheckedAt", ["liveCheckedAt"]),

  /**
   * Fares looked up for one route and pair of dates, shared by every traveler
   * watching them, so each search runs at most once a day. Prices are per
   * passenger, in cents of `currency`. `cents` is absent when nobody had searched it.
   */
  fareCache: defineTable({
    key: v.string(),
    fetchedAt: v.number(),
    cents: v.optional(v.number()),
    offers: v.array(fareOffer),
  }).index("by_key", ["key"]),

  /**
   * Everyone going on a trip. The owner (`trips.userId`) has a row too, so votes
   * count everyone. Members can see the trip, check things off, suggest and vote;
   * the owner also edits the itinerary directly.
   */
  tripMembers: defineTable({
    tripId: v.id("trips"),
    userId: v.string(),
    role: v.union(v.literal("owner"), v.literal("member")),
    name: v.string(),
    imageUrl: v.optional(v.string()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_userId", ["userId"])
    .index("by_tripId_userId", ["tripId", "userId"]),

  /**
   * An activity a member proposes for a day. It's added to the itinerary once more
   * than half of the members vote yes, and dropped once that can no longer happen.
   */
  suggestions: defineTable({
    tripId: v.id("trips"),
    subTripId: v.id("subTrips"),
    authorId: v.string(),
    ...activityFields,
    status: v.union(v.literal("open"), v.literal("accepted"), v.literal("rejected"), v.literal("withdrawn")),
    resolvedAt: v.optional(v.number()),
    /** The activity created when it was accepted. */
    activityId: v.optional(v.id("activities")),
  })
    .index("by_tripId_status", ["tripId", "status"])
    .index("by_subTripId", ["subTripId"]),

  /** Photos travelers add to an activity, to relive the trip later. */
  memories: defineTable({
    tripId: v.id("trips"),
    activityId: v.id("activities"),
    storageId: v.id("_storage"),
    uploadedBy: v.string(),
    caption: v.optional(v.string()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_activityId", ["activityId"])
    .index("by_storageId", ["storageId"]),

  /** Trip journal: a short note from one traveler on a completed activity (one per person per activity). */
  journalNotes: defineTable({
    tripId: v.id("trips"),
    activityId: v.id("activities"),
    authorId: v.string(),
    text: v.string(),
  })
    .index("by_tripId", ["tripId"])
    .index("by_activityId_authorId", ["activityId", "authorId"]),

  /**
   * The AI-written story of a trip, built from what was done, the journal notes
   * and the photos. One per trip; writing it again replaces it. When published,
   * it's public at /share/<trip shareToken>/story.
   */
  tripStories: defineTable({
    tripId: v.id("trips"),
    status: v.union(v.literal("writing"), v.literal("ready"), v.literal("failed")),
    requestedBy: v.string(),
    requestedAt: v.number(),
    title: v.optional(v.string()),
    intro: v.optional(v.string()),
    chapters: v.optional(
      v.array(
        v.object({
          subTripId: v.id("subTrips"),
          heading: v.string(),
          body: v.string(),
          /** Highlights the chapter mentions, in the order they happened. */
          activityIds: v.array(v.id("activities")),
        }),
      ),
    ),
    closing: v.optional(v.string()),
    model: v.optional(v.string()),
    error: v.optional(v.string()),
    isPublished: v.boolean(),
  }).index("by_tripId", ["tripId"]),

  /** Shared packing list: anyone on the trip adds, ticks off or claims items. */
  /**
   * Shared costs: something `paidBy` paid for the people in `splitAmong`.
   * How it's divided is `splitMode` (default "equal") with one `splitValues` entry
   * per person for the other modes. The math lives in lib/settle.ts.
   */
  expenses: defineTable({
    tripId: v.id("trips"),
    description: v.string(),
    amountCents: v.number(),
    paidBy: v.string(),
    splitAmong: v.array(v.string()),
    splitMode: v.optional(splitMode),
    /** Cents for "exact", whole shares for "shares", basis points for "percent". */
    splitValues: v.optional(v.array(v.number())),
    /** What it was paid in (ISO 4217). Missing on old rows, which are in the trip's currency. */
    currency: v.optional(v.string()),
    /** 1 unit of `currency` in the trip's groupCurrency, fixed when it was logged. Missing means 1. */
    rate: v.optional(v.number()),
    /** What kind of cost it was, for the budget overview. Missing on old rows: guessed from the description. */
    category: v.optional(activityCategory),
    createdBy: v.string(),
    /** @deprecated Payments now live in `settlements`; run expenses:migrateLegacySettlements once. */
    isSettlement: v.optional(v.boolean()),
  }).index("by_tripId", ["tripId"]),

  /** Money one traveler sent another to even out the shared costs, in the trip's groupCurrency. */
  settlements: defineTable({
    tripId: v.id("trips"),
    from: v.string(),
    to: v.string(),
    amountCents: v.number(),
    createdBy: v.string(),
  }).index("by_tripId", ["tripId"]),

  /**
   * The trip's group chat. Only people on the trip can read or write it. A message
   * can point at a stop on the itinerary or an idea up for a vote.
   */
  chatMessages: defineTable({
    tripId: v.id("trips"),
    authorId: v.string(),
    /** The author's name when they wrote it, for people who have since left the trip. */
    authorName: v.string(),
    text: v.string(),
    activityId: v.optional(v.id("activities")),
    suggestionId: v.optional(v.id("suggestions")),
    /** Set when the author takes it back; the text is cleared. */
    deletedAt: v.optional(v.number()),
  }).index("by_tripId", ["tripId"]),

  /** Per person per trip: how far they've read the chat, and whether its pushes are muted. */
  chatReads: defineTable({
    tripId: v.id("trips"),
    userId: v.string(),
    lastReadAt: v.number(),
    /** When we last sent them a chat push for this trip, so a busy chat doesn't buzz on every line. */
    lastPushAt: v.optional(v.number()),
    muted: v.optional(v.boolean()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_tripId_userId", ["tripId", "userId"])
    .index("by_userId", ["userId"]),

  /** In-app notifications, one row per recipient. */
  notifications: defineTable({
    userId: v.string(),
    tripId: v.id("trips"),
    kind: v.union(
      v.literal("idea"),
      v.literal("accepted"),
      v.literal("rejected"),
      v.literal("joined"),
      v.literal("expense"),
      v.literal("settled"),
      v.literal("groupPlan"),
      v.literal("priceDrop"),
      v.literal("flightDelay"),
      v.literal("flightGate"),
      v.literal("flightCanceled"),
      v.literal("fareDrop"),
      v.literal("fareTarget"),
    ),
    /** Rendered in the recipient's language when sent; the apps re-render `params` in the reader's current one. */
    text: v.string(),
    params: v.optional(
      v.object({
        name: v.optional(v.string()),
        title: v.optional(v.string()),
        item: v.optional(v.string()),
        count: v.optional(v.number()),
        amountCents: v.optional(v.number()),
        wasCents: v.optional(v.number()),
        currency: v.optional(v.string()),
        time: v.optional(v.string()),
      }),
    ),
    isRead: v.boolean(),
  })
    .index("by_userId", ["userId"])
    .index("by_userId_isRead", ["userId", "isRead"])
    .index("by_tripId", ["tripId"]),

  /**
   * A trip being planned with AI in the background (planning.ts). The apps watch
   * the row, so a phone that locks or loses signal still gets the trip.
   */
  planningJobs: defineTable({
    userId: v.string(),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
    request: planRequest,
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    tripId: v.optional(v.id("trips")),
    /** Why it failed, in the traveler's language. */
    error: v.optional(v.string()),
  }).index("by_userId_status", ["userId", "status"]),

  /** One row per "Improve with AI" request, for the hourly limit. Rows older than an hour are cleared. */
  promptImprovements: defineTable({ userId: v.string(), at: v.number() }).index("by_userId_at", ["userId", "at"]),

  /** Expo push tokens, one per phone. */
  pushTokens: defineTable({ userId: v.string(), token: v.string() }).index("by_userId", ["userId"]).index("by_token", ["token"]),

  packingItems: defineTable({
    tripId: v.id("trips"),
    text: v.string(),
    isPacked: v.boolean(),
    addedBy: v.string(),
    /** Who's bringing it, for shared things like a first-aid kit. */
    claimedBy: v.optional(v.string()),
    /** Set on items the AI suggested (ai.generatePackingList). */
    isAi: v.optional(v.boolean()),
    category: v.optional(packingCategory),
    /** How many per person, e.g. 5 pairs of socks. */
    quantity: v.optional(v.number()),
    /** Why the trip needs it: "Hike on day 3", "Rain on 2 days". In the language it was generated in. */
    reason: v.optional(v.string()),
    /** One per group (first-aid kit), so the apps nudge someone to claim it. */
    isGroupItem: v.optional(v.boolean()),
  }).index("by_tripId", ["tripId"]),

  /** Each AI packing list generation, for the daily limit and the weather it used. */
  packingRuns: defineTable({
    tripId: v.id("trips"),
    userId: v.string(),
    model: v.string(),
    added: v.number(),
    weather: v.optional(tripWeather),
  }).index("by_tripId", ["tripId"]),

  votes: defineTable({
    suggestionId: v.id("suggestions"),
    tripId: v.id("trips"),
    userId: v.string(),
    value: v.union(v.literal("yes"), v.literal("no")),
  })
    .index("by_suggestionId", ["suggestionId"])
    .index("by_suggestionId_userId", ["suggestionId", "userId"])
    .index("by_tripId", ["tripId"]),

  /**
   * Group voting on stops already in the itinerary (lib/groupVotes.ts): one row
   * per person per stop, with a 👍/👎 and an optional top-3 pick (1, 2 or 3).
   * A top pick always counts as 👍.
   */
  activityVotes: defineTable({
    tripId: v.id("trips"),
    activityId: v.id("activities"),
    userId: v.string(),
    value: v.optional(v.union(v.literal("up"), v.literal("down"))),
    pick: v.optional(v.number()),
  })
    .index("by_tripId", ["tripId"])
    .index("by_tripId_userId", ["tripId", "userId"])
    .index("by_activityId_userId", ["activityId", "userId"]),

  /** A day ("Day 1") or a leg ("Kyoto Leg") of a trip. */
  subTrips: defineTable({
    tripId: v.id("trips"),
    title: v.string(),
    dayNumber: v.number(),
    date: v.optional(v.string()),
    location: v.optional(v.string()),
    order: v.number(),
    /** When "local's pick" swapped this day's tourist spots for local favorites. */
    localPickAt: v.optional(v.number()),
  }).index("by_tripId_order", ["tripId", "order"]),

  /**
   * What a day looked like before "local's pick", so the swap can be undone:
   * the activities it replaced and the ones it added. One per day while it's on.
   */
  localPickSnapshots: defineTable({
    subTripId: v.id("subTrips"),
    replaced: v.array(v.object({ ...activityFields, photoCredit: v.optional(v.string()), placeId: v.optional(v.string()), order: v.number() })),
    addedIds: v.array(v.id("activities")),
  }).index("by_subTripId", ["subTripId"]),

  /**
   * Places whose Google photo our /place-photo route may serve. Only place IDs we
   * matched ourselves are served, so the route can't be used to spend our quota.
   */
  placePhotos: defineTable({ placeId: v.string() }).index("by_placeId", ["placeId"]),

  activities: defineTable({
    subTripId: v.id("subTrips"),
    /** Denormalized so a whole trip's activities load with one index read. */
    tripId: v.id("trips"),
    /** Set on a sub-activity: the activity it belongs to. Nesting can go any depth. */
    parentId: v.optional(v.id("activities")),
    ...activityFields,
    /** Photographer of a Google Places photo, shown with it as Google requires. */
    photoCredit: v.optional(v.string()),
    /** Google Places ID (the one thing Google lets us store), for live details like rating and hours. */
    placeId: v.optional(v.string()),
    /** Set once we've searched Google for this activity, so a miss isn't searched again. */
    placeLookedUp: v.optional(v.boolean()),
    isCompleted: v.boolean(),
    completedAt: v.optional(v.number()),
    order: v.number(),
  })
    .index("by_subTripId_order", ["subTripId", "order"])
    .index("by_subTripId_parentId_order", ["subTripId", "parentId", "order"])
    .index("by_parentId", ["parentId"])
    .index("by_tripId", ["tripId"]),
});
