# DOOM

## Accounts, watchlists, and ticket ownership

The site uses Firebase Authentication and Realtime Database. Guests start with an anonymous Firebase account; signing in with Google links that account where possible, preserving its UID and existing tickets. Watch progress is stored at `/users/{uid}/watchProgress/{catalog-id}` and database rules permit each account to read and write only its own records. Google sign-in, persistent browser sessions, and the same UID provide cross-device synchronization.

Ticket records remain in the existing `/tickets` path and keep their current `ownerId` values. Reads remain shared, but direct client writes are denied. Create, update, and delete requests go through authenticated callable Cloud Functions; create and update use a Realtime Database transaction across all tickets to enforce the 25-seat maximum atomically and retain per-ticket ownership checks. Existing records are not migrated or deleted. Legacy records without an owner remain visible but cannot be edited or deleted.

Enable Anonymous and Google providers in Firebase Authentication. Configure authorized OAuth domains and the Firebase Realtime Database. Install dependencies and run the authorization, privacy, and concurrent-capacity tests against the local emulators:

```sh
npm install
npm run test:security
```

Set the provider keys as Firebase Functions secrets (never add them to `index.html`, `.env` committed to Git, or client configuration):

```sh
firebase functions:secrets:set TMDB_API_KEY
firebase functions:secrets:set MDBLIST_API_KEY
```

`TMDB_API_KEY` powers catalog search, official TMDB posters, synopses, runtime, and TMDB ratings. `MDBLIST_API_KEY` provides IMDb, Rotten Tomatoes, and Letterboxd ratings when MDBList supplies them. The backend proxy caches successful catalog responses in memory for six hours, limits refresh requests per account, handles provider timeouts, and labels missing ratings as unavailable. If either secret is not configured, the list and personal progress remain usable while metadata stays unavailable.

Deploy the static site, database rules, and functions:

```sh
firebase login
firebase deploy --only hosting,database,functions --project doom-9ac4c
```

The deployment uses the Firebase-provided `doom-9ac4c.web.app` and `doom-9ac4c.firebaseapp.com` domains. Review production rules before deployment; the rules file is authoritative for the database paths in this application.

## Booking confirmation effect

The user-authorized `assets/doom-confirmation.mp3` clip plays once from its beginning when a new booking is submitted. Playback errors do not block booking; playback pauses when the page is hidden or unloaded. The green confirmation flare is CSS-only and does not depict a character.

The background track `assets/avengers-theme.webm` is 247 seconds long and is configured to autoplay and loop. Browsers may block audible autoplay until a user gesture; the page attempts playback on load and retries on the first pointer or keyboard interaction. A short arrow callout points to the visible music button while playback is blocked, and disappears once music starts.
