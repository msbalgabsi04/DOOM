import { initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";

const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
const databaseUrl = projectId
  ? process.env.FIREBASE_DATABASE_EMULATOR_HOST
    ? `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}?ns=${projectId}-default-rtdb`
    : `https://${projectId}-default-rtdb.firebaseio.com`
  : undefined;
initializeApp(projectId ? { projectId, databaseURL: databaseUrl } : undefined);

const ticketsRef = getDatabase().ref("tickets");
const TOTAL_SEATS = 25;
const TMDB_API_KEY = defineSecret("TMDB_API_KEY");
const MDBLIST_API_KEY = defineSecret("MDBLIST_API_KEY");
const CATALOG = [
  { id: "x-men-2000", title: "X-Men", year: 2000, type: "movie" },
  { id: "x2-2003", title: "X2", year: 2003, type: "movie" },
  { id: "captain-america-the-first-avenger-2011", title: "Captain America: The First Avenger", year: 2011, type: "movie" },
  { id: "the-avengers-2012", title: "The Avengers", year: 2012, type: "movie" },
  { id: "avengers-infinity-war-2018", title: "Avengers: Infinity War", year: 2018, type: "movie" },
  { id: "avengers-endgame-2019", title: "Avengers: Endgame", year: 2019, type: "movie" },
  { id: "loki-2021", title: "Loki", year: 2021, type: "series", seasons: 2 },
  { id: "shang-chi-2021", title: "Shang-Chi and the Legend of the Ten Rings", year: 2021, type: "movie" },
  { id: "spider-man-no-way-home-2021", title: "Spider-Man: No Way Home", year: 2021, type: "movie" },
  { id: "doctor-strange-multiverse-of-madness-2022", title: "Doctor Strange in the Multiverse of Madness", year: 2022, type: "movie" },
  { id: "black-panther-wakanda-forever-2022", title: "Black Panther: Wakanda Forever", year: 2022, type: "movie" },
  { id: "deadpool-and-wolverine-2024", title: "Deadpool & Wolverine", year: 2024, type: "movie" },
  { id: "captain-america-brave-new-world-2025", title: "Captain America: Brave New World", year: 2025, type: "movie" },
  { id: "thunderbolts-2025", title: "Thunderbolts*", year: 2025, type: "movie" },
  { id: "fantastic-four-first-steps-2025", title: "The Fantastic Four: First Steps", year: 2025, type: "movie" }
];
const catalogCache = new Map();
const catalogRequests = new Map();
const CATALOG_CACHE_MS = 6 * 60 * 60 * 1000;
const CATALOG_REQUESTS_PER_MINUTE = 10;
const SEAT_LABELS = {
  1: "مقعد واحد",
  2: "2 مقعد",
  3: "3 مقاعد",
  4: "4 مقاعد"
};
const TICKET_FIELDS = ["name", "seatCount", "excite", "msg"];
const TICKET_ID_PATTERN = /^[A-Za-z0-9_-]{20}$/;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireUser(request) {
  if (!request.auth?.uid) {
    throw new HttpsError("unauthenticated", "Sign in before managing tickets.");
  }
  return request.auth.uid;
}

function parseTicketFields(data, allowedKeys) {
  if (!isRecord(data) || Object.keys(data).some(key => !allowedKeys.includes(key))) {
    throw new HttpsError("invalid-argument", "Ticket data contains invalid fields.");
  }

  const name = typeof data.name === "string" ? data.name.trim() : "";
  const seatCount = data.seatCount;
  const excite = data.excite;
  const msg = data.msg === undefined ? "" : data.msg;

  if (!name || name.length > 28) {
    throw new HttpsError("invalid-argument", "Name must contain 1 to 28 characters.");
  }
  if (!Number.isInteger(seatCount) || !Object.hasOwn(SEAT_LABELS, seatCount)) {
    throw new HttpsError("invalid-argument", "Seat count must be between 1 and 4.");
  }
  if (!Number.isInteger(excite) || excite < 1 || excite > 4) {
    throw new HttpsError("invalid-argument", "Excitement rating is invalid.");
  }
  if (typeof msg !== "string" || msg.length > 140) {
    throw new HttpsError("invalid-argument", "Message must not exceed 140 characters.");
  }

  return {
    name,
    seats: SEAT_LABELS[seatCount],
    seatCount,
    excite,
    msg: msg.trim()
  };
}

function requireTicketId(ticketId) {
  if (typeof ticketId !== "string" || !TICKET_ID_PATTERN.test(ticketId)) {
    throw new HttpsError("invalid-argument", "Ticket ID is invalid.");
  }
  return ticketId;
}

function seatCountFor(ticket) {
  const count = Number(ticket?.seatCount);
  if (Number.isInteger(count) && count > 0) return count;

  const seats = String(ticket?.seats || "مقعد واحد");
  if (seats === "مقعد واحد") return 1;
  const parsed = Number.parseInt(seats, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

function bookedSeats(tickets) {
  return Object.values(tickets).reduce((total, ticket) => total + seatCountFor(ticket), 0);
}

function ticketCode(ticketId) {
  return `AD-2026-${ticketId.toUpperCase()}`;
}

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) {
    throw new Error(`Metadata provider returned HTTP ${response.status}.`);
  }
  return response.json();
}

function ratingValue(scores, names) {
  const score = scores?.find(item =>
    names.includes(String(item?.provider || item?.source || item?.name || "").toLowerCase())
  );
  const value = score?.value ?? score?.score;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function currentRatings(tmdb, mdblist) {
  const scores = Array.isArray(mdblist?.ratings) ? mdblist.ratings : [];
  const updatedAt = new Date().toISOString();
  const tmdbScore = Number(tmdb.vote_average);
  const tmdbRating = Number.isFinite(tmdbScore) && tmdbScore > 0 && tmdb.vote_count > 0
    ? `${tmdbScore.toFixed(1)}/10`
    : null;
  return {
    imdb: { value: ratingValue(scores, ["imdb"]), source: "MDBList", updatedAt },
    rottenTomatoes: { value: ratingValue(scores, ["tomatoes", "rotten tomatoes", "rottentomatoes"]), source: "MDBList", updatedAt },
    tmdb: { value: tmdbRating || ratingValue(scores, ["tmdb"]), source: tmdbRating ? "TMDB" : "MDBList", updatedAt },
    letterboxd: { value: ratingValue(scores, ["letterboxd"]), source: "MDBList", updatedAt }
  };
}

async function catalogItem(item, tmdbKey, mdblistKey) {
  const type = item.type === "series" ? "tv" : "movie";
  const search = new URL(`https://api.themoviedb.org/3/search/${type}`);
  search.searchParams.set("api_key", tmdbKey);
  search.searchParams.set("query", item.title);
  search.searchParams.set(type === "tv" ? "first_air_date_year" : "year", String(item.year));
  const results = await fetchJson(search);
  const match = results.results?.find(result => {
    const date = result.release_date || result.first_air_date || "";
    return date.startsWith(String(item.year));
  });
  if (!match?.id) {
    return {
      ...item,
      overview: "",
      poster: null,
      duration: null,
      metadataError: true,
      ratings: currentRatings({}, null)
    };
  }

  const detail = await fetchJson(
    `https://api.themoviedb.org/3/${type}/${match.id}?api_key=${encodeURIComponent(tmdbKey)}&append_to_response=external_ids`
  );
  let mdblist = null;
  let mdblistUnavailable = false;
  if (detail.external_ids?.imdb_id && mdblistKey) {
    try {
      mdblist = await fetchJson(
        `https://mdblist.com/api/?i=${encodeURIComponent(detail.external_ids.imdb_id)}&apikey=${encodeURIComponent(mdblistKey)}`
      );
    } catch (error) {
      mdblistUnavailable = true;
      console.warn(`MDBList unavailable for ${item.id}:`, error.message);
    }
  }

  const runtime = item.type === "series"
    ? (detail.number_of_seasons ? `${detail.number_of_seasons} Seasons` : `${item.seasons} Seasons`)
    : (detail.runtime ? `${detail.runtime} min` : null);
  return {
    ...item,
    tmdbId: detail.id,
    overview: detail.overview || "",
    poster: detail.poster_path ? `https://image.tmdb.org/t/p/w500${detail.poster_path}` : null,
    duration: runtime,
    mdblistUnavailable,
    ratings: currentRatings(detail, mdblist)
  };
}

function enforceCatalogRateLimit(uid) {
  const now = Date.now();
  const recent = (catalogRequests.get(uid) || []).filter(timestamp => now - timestamp < 60000);
  if (recent.length >= CATALOG_REQUESTS_PER_MINUTE) {
    throw new HttpsError("resource-exhausted", "Catalog refresh limit reached. Try again in a minute.");
  }
  recent.push(now);
  catalogRequests.set(uid, recent);
}

export const createTicket = onCall({ region: "us-central1" }, async request => {
  const ownerId = requireUser(request);
  const fields = parseTicketFields(request.data, TICKET_FIELDS);
  const ticketId = ticketsRef.push().key;
  if (!ticketId) {
    throw new HttpsError("internal", "Could not generate a ticket ID.");
  }

  const ticket = {
    ...fields,
    id: ticketId,
    ticketCode: ticketCode(ticketId),
    ownerId,
    ts: Date.now()
  };
  let failure = "capacity";
  const result = await ticketsRef.transaction(current => {
    const tickets = isRecord(current) ? current : {};
    if (Object.hasOwn(tickets, ticketId)) {
      failure = "collision";
      return;
    }
    if (bookedSeats(tickets) + ticket.seatCount > TOTAL_SEATS) {
      failure = "capacity";
      return;
    }
    return { ...tickets, [ticketId]: ticket };
  }, undefined, false);

  if (!result.committed) {
    if (failure === "capacity") {
      throw new HttpsError("resource-exhausted", "Not enough seats remain.");
    }
    throw new HttpsError("aborted", "Could not reserve a unique ticket ID.");
  }

  return { ticket };
});

export const updateTicket = onCall({ region: "us-central1" }, async request => {
  const ownerId = requireUser(request);
  const allowedKeys = ["ticketId", ...TICKET_FIELDS];
  if (!isRecord(request.data) || Object.keys(request.data).some(key => !allowedKeys.includes(key))) {
    throw new HttpsError("invalid-argument", "Ticket data contains invalid fields.");
  }
  const ticketId = requireTicketId(request.data.ticketId);
  const fieldData = { ...request.data };
  delete fieldData.ticketId;
  const fields = parseTicketFields(fieldData, TICKET_FIELDS);
  let failure = "permission";

  const result = await ticketsRef.transaction(current => {
    if (current === null) return null;
    const tickets = isRecord(current) ? current : {};
    const existing = tickets[ticketId];
    if (!isRecord(existing) || existing.ownerId !== ownerId) {
      failure = "permission";
      return;
    }

    const otherTickets = Object.fromEntries(
      Object.entries(tickets).filter(([id]) => id !== ticketId)
    );
    if (bookedSeats(otherTickets) + fields.seatCount > TOTAL_SEATS) {
      failure = "capacity";
      return;
    }

    return {
      ...tickets,
      [ticketId]: {
        ...existing,
        ...fields,
        id: ticketId,
        ownerId: existing.ownerId,
        ticketCode: existing.ticketCode || ticketCode(ticketId),
        updatedAt: Date.now()
      }
    };
  }, undefined, false);

  if (!result.committed) {
    if (failure === "capacity") {
      throw new HttpsError("resource-exhausted", "Not enough seats remain for this update.");
    }
    throw new HttpsError("permission-denied", "You cannot update this ticket.");
  }

  return { ticket: result.snapshot.child(ticketId).val() };
});

export const deleteTicket = onCall({ region: "us-central1" }, async request => {
  const ownerId = requireUser(request);
  if (!isRecord(request.data) || Object.keys(request.data).some(key => key !== "ticketId")) {
    throw new HttpsError("invalid-argument", "Ticket data contains invalid fields.");
  }
  const ticketId = requireTicketId(request.data.ticketId);
  let ownsTicket = false;

  const result = await ticketsRef.transaction(current => {
    if (current === null) return null;
    const tickets = isRecord(current) ? current : {};
    const existing = tickets[ticketId];
    if (!isRecord(existing) || existing.ownerId !== ownerId) {
      ownsTicket = false;
      return;
    }
    ownsTicket = true;
    const remaining = { ...tickets };
    delete remaining[ticketId];
    return Object.keys(remaining).length ? remaining : null;
  }, undefined, false);

  if (!result.committed || !ownsTicket) {
    throw new HttpsError("permission-denied", "You cannot delete this ticket.");
  }
  return { id: ticketId };
});

export const getDoomsdayCatalog = onCall({
  region: "us-central1",
  secrets: [TMDB_API_KEY, MDBLIST_API_KEY]
}, async request => {
  const uid = requireUser(request);
  enforceCatalogRateLimit(uid);
  const tmdbKey = TMDB_API_KEY.value();
  const mdblistKey = MDBLIST_API_KEY.value();
  if (!tmdbKey || !mdblistKey) {
    throw new HttpsError(
      "failed-precondition",
      "Configure TMDB_API_KEY and MDBLIST_API_KEY as Firebase Functions secrets."
    );
  }

  const cacheKey = `${tmdbKey.slice(-6)}:${mdblistKey.slice(-6)}`;
  const cached = catalogCache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < CATALOG_CACHE_MS) {
    return { items: cached.items, updatedAt: cached.updatedAt };
  }

  const results = await Promise.allSettled(
    CATALOG.map(item => catalogItem(item, tmdbKey, mdblistKey))
  );
  const items = results.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    console.error(`Could not load catalog item ${CATALOG[index].id}:`, result.reason);
    return {
      ...CATALOG[index],
      overview: "",
      poster: null,
      duration: CATALOG[index].type === "series" ? `${CATALOG[index].seasons} Seasons` : null,
      metadataError: true,
      ratings: currentRatings({}, null)
    };
  });
  const updatedAt = new Date().toISOString();
  catalogCache.set(cacheKey, { items, updatedAt, createdAt: Date.now() });
  return { items, updatedAt };
});
