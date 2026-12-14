# Aarviko Workforce

Attendance, live screen and camera view, payroll, and a "strict" tracker (recording, attention checks, alerts, reports) for a small team: one manager and a few employees.

- Frontend: static files, no build step. `index.html`, `app.js` (core), `attention-core.js` (pure attention logic), `strict.js` (strict-mode features). Deployed on Vercel; `vercel.json` sets no-cache for app files and a 1-day cache for `/vendor/*`.
- Backend: Supabase (Auth, Postgres with RLS, Realtime, private Storage bucket `recordings`). All writes by employees go through `security definer` RPCs that check the session.
- Live view: WebRTC, signalled over a private Realtime channel; falls back to JPEG relay frames when the network blocks direct video. Live video flows only while the manager has the Live tab open.

## Payroll rules
- Shift starts 10:00 IST. On time until 10:10:59. Later login: 1/4 of that day's pay is cut.
- No login on a working day: no pay for that day. Sundays and manager-marked festivals are paid.
- Day rate = monthly salary / days in the month. Employees cannot see anything about pay (RLS and RPCs enforce it).
- 5 minutes without activity starts an idle break (setting). Lunch is 60 minutes. One session per employee.
- Screen share must be "Entire Screen".

## Strict mode
Everything below is shown to the employee in a consent screen first. Sharing cannot start until they accept; the accepted text and settings are saved (`policy_acceptances`).

**Recorded** (per-employee switches in the manager's Settings tab: `record_screen`, `record_camera`): the shared screen and the camera, as short WebM segments in the private `recordings` bucket (`<user>/<IST day>/<kind>_<ms>.webm`), indexed in the `recordings` table. Recording pauses during lunch unless `record_lunch` is on.

**Logged**: every event with a timestamp (`events`), state and screen change from the heartbeat (`activity_log`), and every `telemetry_s` seconds (default 60) the *count* of key presses, clicks, mouse moves and scrolls plus camera, sharing, visibility, monitors and recording state (`telemetry`). Typed text and which keys are pressed are never captured.

**Camera checks** (run in the employee's own browser, nothing is uploaded for detection): not in front of the camera, looking away, camera covered or dark, frozen image (photo or loop), more than one person, virtual camera. Each alert saves a camera and a screen evidence picture. Also logged: share stopped, camera off, tab closed, connection lost, second monitor, screen locked, offline.

**Chat**: a Chat button (bottom right) on both sides. One thread per employee, plain text, stored in `messages`; the employee sees only their own thread. Unread count shows on the button, in the tab title and on the app icon.

**Manager side**: pop-ups with sound and a desktop notification while the console is open, an inbox for alerts missed while it was closed, a Recordings tab (timeline, synced screen and camera playback, evidence gallery), a Reports tab (violations, full log, CSV exports) and thresholds in Settings (`attn_away_s`, `attn_look_s`, `rec_segment_s`, `telemetry_s`, `retention_days`, `record_lunch`).

**Retention**: files older than `retention_days` (default 14) are deleted by the "Delete files past retention" button, and automatically at most once per 12 hours while a manager has the console open.

### Limits
- A web page cannot see other apps, other websites, or keys typed outside its own tab. That would need a native agent or a browser extension.
- A browser cannot force its window to the front. Alerts use a desktop notification, a toast, a sound and a flashing tab title; Chrome must be open and the console tab kept active.
- Head-turn detection compares the nose position between the jaw edges. Thresholds (`classifyFace` in `attention-core.js`) were tuned on sample photos and a test harness, not on real turned heads. Tune them on site. Looking down at a phone usually shows up as "not in front of the camera".
- A mouse jiggler, a second monitor showing something else, or direct API tampering cannot be fully prevented.
- Storage: expect roughly 100 to 140 MB per employee per day for screen and 200 to 360 MB for camera (estimates, not measured on real use). The free Supabase plan has 1 GB, so use a paid plan or a short retention.

## Develop and test
```bash
node --test tests/attention-core.test.js   # unit tests for the attention logic
python3 -m http.server 8131                # then open http://localhost:8131
```
Use Chrome or Edge on employee machines. Add a TURN server to `iceServers` in `app.js` if direct video never connects.

## Database
`supabase/migrations/` holds the exact SQL applied for strict mode. Earlier schema changes were applied directly to the live project and are not all in that folder, so it is a record, not a script to rebuild the database. Take a full dump (`supabase db dump`) before relying on the repo to recreate it.
