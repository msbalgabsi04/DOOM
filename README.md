# DOOM

## Ticket ownership and deployment

Ticket reads and create/update/delete operations use the Firebase web SDK directly. The current Firebase UID is written as `ownerId`; Realtime Database rules require it to match the authenticated user when creating a ticket and keep it immutable when updating. Deletes are allowed only when the stored owner matches the authenticated UID. Cloud Functions are not used by the website for ticket operations.

Ticket identity uses the existing Firebase Anonymous Authentication provider. A Firebase UID is persisted by the browser and is the owner identity for that anonymous account. To let people recover tickets on another device, link the anonymous account to a permanent Firebase sign-in provider. Existing `/tickets` records are kept in place. Records without an `ownerId` remain visible but are not editable or deletable because their owners cannot be verified safely.

Enable Anonymous Authentication in Firebase before using the app. Install dependencies and run the ownership/rules tests against the local Auth and Database emulators:

```sh
npm install
npm run test:security
```

Deploy the static site to Firebase Hosting:

```sh
firebase login
firebase deploy --only hosting --project doom-9ac4c
```

The deployment uses the Firebase-provided `doom-9ac4c.web.app` and `doom-9ac4c.firebaseapp.com` domains. Database rules are deployed separately with `firebase deploy --only database --project doom-9ac4c`; review and merge any existing production/admin rules before deploying because this replaces the live rules. The displayed remaining-seat count is checked by the client for normal booking flows; direct client writes cannot guarantee the global seat limit under concurrent or modified clients.

## Booking confirmation effect

The user-authorized `assets/doom-confirmation.mp3` clip plays once from its beginning when a new booking is submitted. Playback errors do not block booking; playback pauses when the page is hidden or unloaded. The green confirmation flare is CSS-only and does not depict a character.

The background track `assets/avengers-theme.webm` is 247 seconds long and is configured to autoplay and loop. Browsers may block audible autoplay until a user gesture; the page attempts playback on load and retries on the first pointer or keyboard interaction. A short arrow callout points to the visible music button while playback is blocked, and disappears once music starts.
