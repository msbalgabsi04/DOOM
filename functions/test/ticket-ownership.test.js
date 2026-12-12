import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";

const projectId = process.env.GCLOUD_PROJECT || "demo-doom";
const authEmulator = "http://127.0.0.1:9099";
const databaseEmulator = "http://127.0.0.1:9000";
const databaseNamespace = `${projectId}-default-rtdb`;

function databaseUrl(path, token) {
  const url = new URL(`${databaseEmulator}/${path}.json`);
  url.searchParams.set("ns", databaseNamespace);
  if (token) url.searchParams.set("auth", token);
  return url;
}

async function createAnonymousUser() {
  const response = await fetch(
    `${authEmulator}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ returnSecureToken: true })
    }
  );
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function writeDatabase(path, method, token, body) {
  const response = await fetch(databaseUrl(path, token), {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.text() };
}

async function expectDatabaseDenied(path, method, token, body) {
  const response = await writeDatabase(path, method, token, body);
  assert.ok(
    response.status === 401 || response.status === 403,
    `Expected a denied database write, got ${response.status}: ${response.body}`
  );
  assert.match(response.body, /permission.?denied|not authorized/i);
}

async function readDatabase(path, token) {
  const response = await fetch(databaseUrl(path, token));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

function makeTicket(id, ownerId, name = "Premiere guest") {
  return {
    id,
    ownerId,
    name,
    seats: "مقعد واحد",
    seatCount: 1,
    excite: 3,
    msg: "",
    ticketCode: `AD-2026-${id.toUpperCase()}`,
    ts: Date.now()
  };
}

async function seedLegacyTicket(id) {
  const adminApp = initializeApp({
    projectId,
    databaseURL: `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}?ns=${databaseNamespace}`
  }, "ownership-test");
  try {
    await getDatabase(adminApp).ref(`tickets/${id}`).set({
      id,
      name: "Legacy booking",
      seats: "مقعد واحد",
      seatCount: 1,
      excite: 3,
      msg: "",
      ticketCode: `AD-2026-${id.toUpperCase()}`,
      ts: 1
    });
  } finally {
    await deleteApp(adminApp);
  }
}

async function main() {
  assert.ok(
    process.env.FIREBASE_DATABASE_EMULATOR_HOST,
    "Run these tests using the configured Firebase emulators."
  );

  const legacyId = "legacy-ticket-000001";
  const ahmedTicketId = "ticket-ahmed-000001";
  const mohammedTicketId = "ticket-mohammed-0001";
  await seedLegacyTicket(legacyId);

  const [ahmed, mohammed] = await Promise.all([
    createAnonymousUser(),
    createAnonymousUser()
  ]);
  assert.notEqual(ahmed.localId, mohammed.localId);

  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "PUT",
    undefined,
    makeTicket(ahmedTicketId, ahmed.localId)
  );
  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "PUT",
    mohammed.idToken,
    makeTicket(ahmedTicketId, ahmed.localId)
  );

  const created = makeTicket(ahmedTicketId, ahmed.localId, "Ahmed");
  const createResponse = await writeDatabase(
    `tickets/${ahmedTicketId}`,
    "PUT",
    ahmed.idToken,
    created
  );
  assert.equal(createResponse.status, 200, createResponse.body);

  const visibleTickets = await readDatabase("tickets", mohammed.idToken);
  assert.equal(visibleTickets[ahmedTicketId].ownerId, ahmed.localId);
  assert.equal(visibleTickets[legacyId].ownerId, undefined);
  await expectDatabaseDenied("tickets", "GET", undefined);

  const updated = await writeDatabase(
    `tickets/${ahmedTicketId}`,
    "PATCH",
    ahmed.idToken,
    {
      id: ahmedTicketId,
      ownerId: ahmed.localId,
      name: "Ahmed Updated"
    }
  );
  assert.equal(updated.status, 200, updated.body);
  assert.equal((await readDatabase(`tickets/${ahmedTicketId}`, mohammed.idToken)).name, "Ahmed Updated");

  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "PATCH",
    mohammed.idToken,
    { ownerId: mohammed.localId, name: "Hijacked" }
  );
  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "PATCH",
    ahmed.idToken,
    { ownerId: mohammed.localId }
  );
  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "PATCH",
    ahmed.idToken,
    { id: mohammedTicketId }
  );
  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "PATCH",
    ahmed.idToken,
    { isAdmin: true }
  );
  await expectDatabaseDenied(
    `tickets/${ahmedTicketId}`,
    "DELETE",
    mohammed.idToken
  );

  await expectDatabaseDenied(
    `tickets/${legacyId}`,
    "PATCH",
    ahmed.idToken,
    { name: "Claimed legacy record" }
  );
  await expectDatabaseDenied(
    `tickets/${legacyId}`,
    "DELETE",
    ahmed.idToken
  );

  const deleteResponse = await writeDatabase(
    `tickets/${ahmedTicketId}`,
    "DELETE",
    ahmed.idToken
  );
  assert.equal(deleteResponse.status, 200, deleteResponse.body);
  const remaining = await readDatabase("tickets", mohammed.idToken);
  assert.deepEqual(Object.keys(remaining), [legacyId]);
  assert.equal(remaining[legacyId].name, "Legacy booking");
  console.log("Passed: client writes, per-ticket ownership rules, immutable owners, field validation, and legacy preservation.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
