import { initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";
import { HttpsError, onCall } from "firebase-functions/v2/https";

const projectId = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
const databaseUrl = projectId
  ? process.env.FIREBASE_DATABASE_EMULATOR_HOST
    ? `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}?ns=${projectId}-default-rtdb`
    : `https://${projectId}-default-rtdb.firebaseio.com`
  : undefined;
initializeApp(projectId ? { projectId, databaseURL: databaseUrl } : undefined);

const ticketsRef = getDatabase().ref("tickets");
const TOTAL_SEATS = 10;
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
