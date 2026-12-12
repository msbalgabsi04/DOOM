import assert from "node:assert/strict";
import { deleteApp, initializeApp } from "firebase-admin/app";
import { getDatabase } from "firebase-admin/database";

const projectId = process.env.GCLOUD_PROJECT || "demo-doom";
const authEmulator = "http://127.0.0.1:9099";
const databaseEmulator = "http://127.0.0.1:9000";
const functionsEmulator = "http://127.0.0.1:5001";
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

async function readDatabase(path, token) {
  const response = await fetch(databaseUrl(path, token));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function expectDenied(response) {
  assert.ok(
    response.status === 401 || response.status === 403,
    `Expected a denied request, got ${response.status}: ${response.body}`
  );
  assert.match(response.body, /permission.?denied|not authorized/i);
}

async function invokeFunction(name, token, data) {
  const response = await fetch(
    `${functionsEmulator}/${projectId}/us-central1/${name}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ data })
    }
  );
  return { status: response.status, body: await response.json() };
}

async function seedLegacyTicket() {
  const app = initializeApp({
    projectId,
    databaseURL: `http://${process.env.FIREBASE_DATABASE_EMULATOR_HOST}?ns=${databaseNamespace}`
  }, "capacity-test-seed");
  try {
    await getDatabase(app).ref("tickets/legacy-ticket-000001").set({
      id: "legacy-ticket-000001",
      name: "Legacy booking",
      seats: "مقعد واحد",
      seatCount: 1,
      excite: 3,
      msg: "",
      ticketCode: "AD-2026-LEGACY",
      ts: 1
    })
  } finally {
    await deleteApp(app);
  }
}

function ticketPayload(name = "Premiere guest") {
  return { name, seatCount: 1, excite: 3, msg: "" };
}

async function main() {
  assert.ok(process.env.FIREBASE_DATABASE_EMULATOR_HOST, "Run using the Firebase emulators.");
  await seedLegacyTicket();

  const [ahmed, mohammed] = await Promise.all([
    createAnonymousUser(),
    createAnonymousUser()
  ]);
  assert.notEqual(ahmed.localId, mohammed.localId);

  const sharedTickets = await readDatabase("tickets", mohammed.idToken);
  assert.equal(sharedTickets["legacy-ticket-000001"].name, "Legacy booking");
  await expectDenied(await writeDatabase(
    "tickets/client-created",
    "PUT",
    ahmed.idToken,
    { ownerId: ahmed.localId }
  ));
  await expectDenied(await writeDatabase("tickets/legacy-ticket-000001", "DELETE", ahmed.idToken));

  const ownProgress = await writeDatabase(
    `users/${ahmed.localId}/watchProgress/x-men-2000`,
    "PUT",
    ahmed.idToken,
    { watched: true, updatedAt: Date.now() }
  );
  assert.equal(ownProgress.status, 200, ownProgress.body);
  const savedProgress = await readDatabase(`users/${ahmed.localId}/watchProgress`, ahmed.idToken);
  assert.equal(savedProgress["x-men-2000"].watched, true);
  assert.equal(await readDatabase(`users/${mohammed.localId}/watchProgress`, mohammed.idToken), null);
  const mohammedProgress = await writeDatabase(
    `users/${mohammed.localId}/watchProgress/x-men-2000`,
    "PUT",
    mohammed.idToken,
    { watched: true, updatedAt: Date.now() }
  );
  assert.equal(mohammedProgress.status, 200, mohammedProgress.body);
  await expectDenied(await writeDatabase(
    `users/${ahmed.localId}/watchProgress/x-men-2000`,
    "PUT",
    mohammed.idToken,
    { watched: false, updatedAt: Date.now() }
  ));
  assert.equal(
    (await readDatabase(`users/${ahmed.localId}/watchProgress/x-men-2000`, ahmed.idToken)).watched,
    true
  );
  assert.equal(
    (await readDatabase(`users/${mohammed.localId}/watchProgress/x-men-2000`, mohammed.idToken)).watched,
    true
  );
  const privateRead = await fetch(databaseUrl(`users/${ahmed.localId}/watchProgress`, mohammed.idToken));
  await expectDenied({ status: privateRead.status, body: await privateRead.text() });

  const attempts = await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      invokeFunction("createTicket", index % 2 ? ahmed.idToken : mohammed.idToken, ticketPayload(`Guest ${index}`))
    )
  );
  const successful = attempts.filter(result => result.status === 200);
  const rejected = attempts.filter(result => result.status !== 200);
  assert.equal(successful.length, 24, JSON.stringify(attempts));
  assert.equal(rejected.length, 1, JSON.stringify(rejected));
  assert.equal(rejected[0].body.error?.status, "RESOURCE_EXHAUSTED");
  const afterConcurrentBooking = await readDatabase("tickets", ahmed.idToken);
  assert.equal(Object.keys(afterConcurrentBooking).length, 25);
  const bookedSeatTotal = Object.values(afterConcurrentBooking)
    .reduce((total, ticket) => total + Number(ticket.seatCount || 1), 0);
  assert.equal(bookedSeatTotal, 25);

  const ownedTicket = successful[0].body.result.ticket;
  const nonOwnerUpdate = await invokeFunction("updateTicket", mohammed.idToken, {
    ticketId: ownedTicket.id,
    ...ticketPayload("Hijacked")
  });
  assert.equal(nonOwnerUpdate.body.error?.status, "PERMISSION_DENIED");
  const nonOwnerDelete = await invokeFunction("deleteTicket", mohammed.idToken, { ticketId: ownedTicket.id });
  assert.equal(nonOwnerDelete.body.error?.status, "PERMISSION_DENIED");

  const ownerUpdate = await invokeFunction("updateTicket", ownedTicket.ownerId === ahmed.localId
    ? ahmed.idToken : mohammed.idToken, {
    ticketId: ownedTicket.id,
    ...ticketPayload("Updated by owner")
  });
  assert.equal(ownerUpdate.status, 200, JSON.stringify(ownerUpdate.body));
  assert.equal(ownerUpdate.body.result.ticket.name, "Updated by owner");

  console.log("Passed: private per-user watch progress, immutable ticket access, atomic 25-seat capacity under concurrency, and ticket ownership.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
