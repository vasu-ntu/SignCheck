# SignCheck

SignCheck is a browser-based ASL practice application. It is intentionally scoped to isolated signs and a small initial vocabulary while the landmark comparison and feedback pipeline is developed.

## Current development flow

```text
React client -> camera permission -> landmark capture boundary
             -> application API -> attempt persistence
```

Users sign up and sign in with a username and password, and each user only sees their own attempts. Accounts, sessions, attempts and the sign list are stored in a SQLite database at `data/signcheck.db`, using Node's built-in `node:sqlite` module (no extra package). The server creates it on first start, adds any new signs from `data/signs.json`, and makes a dated copy in `data/backups/` on start-up and every 24 hours, keeping the newest 7. The database and backups are ignored by Git.

Data saved before the database existed (`data/users.json`, `data/sessions.json` and `data/attempts.json`) is copied into the database once, on the first start. Those JSON files are only read, never changed, and are also ignored by Git.

## Practice session

**Try it yourself** first explains why the camera is needed, then asks for camera permission. During a session the reference animation and the camera are shown side by side, with the score and feedback underneath. The countdown and the 3-second attempt can be paused, resumed or stopped (stopping saves nothing). The camera turns off as soon as scoring starts, or when you leave the session. If you leave while the browser is still asking for camera permission, the camera is switched off as soon as the answer arrives. After scoring, your attempt is replayed as a skeleton next to the reference (from the hand and body points only; no video is stored), with a confidence value and an option to discard the attempt. If nothing was tracked, or too few hand points were found, the attempt is rejected with an explanation instead of a score. Attempts with fewer than 8 frames, data in the wrong format, or the shoulders missing from most frames are also rejected with a clear message. The reference can play at normal or half speed.

Results are saved through a receipt: each analysis is stored on the server and returns a receipt, and saving an attempt hands that receipt back. The saved score, feedback and scoring version come from the server's own record, so a made-up result can't be saved, a result can only be saved once, and only by the person who did the attempt. Receipts expire after 30 minutes. If saving fails (for example the server has stopped), the score stays on screen with a **Try saving again** button that uses the same receipt. Reference video uploads are checked to make sure the file really is an MP4, MOV or WebM video.

## Scoring

Scoring (`server/scoring.js`, version `landmark-trajectory-v6-dtw`) works like this:

1. It trims the still frames from both recordings and lines the attempt up with the reference in time (dynamic time warping), so signing faster or slower isn't penalised.
2. It compares the attempt with the three most complete reference recordings for the sign and keeps the best match. It also tries the attempt with the hands swapped and as a mirror image, so either hand can be used.
3. The score is 80% hand position (how close each hand point is) and 20% palm movement. If the palm movement can't be measured, the score uses hand position alone.

Feedback lists up to three specific issues: where the signing hand was, which fingers were shaped differently, and the part of the sign (start, middle or end) where the movement differed most. The joints furthest from the reference are marked red on the attempt replay.

The limits for flagging issues were calibrated on the 60 dataset recordings with at least 10 hand frames. Each recording was compared with recordings of the same sign by other signers and with other signs:

| | Same sign (median) | Different sign (median) | Chance a correct sign scores higher than a wrong one |
|---|---|---|---|
| Previous scoring (v5) | 20 | 19 | 0.58 |
| Current scoring (v6) | 56 | 38 | 0.86 |

Hand position and shape issues are raised for about 18% of same-sign comparisons and 85% of different-sign comparisons. Movement comparisons did not separate correct from incorrect signs on this data, so movement feedback is worded as "where your movement differed most" rather than as an error, and movement counts for only 20% of the score.

## My progress

My progress shows your totals, badges, best and average score per sign, goals, a score trend per sign, your practice history (with delete) and the leaderboard. Badges are worked out from your saved attempts: first attempt, 10 attempts, a first score of 80% or more, and 80% or more on every sign. A goal is a target score for a sign; it appears as a marker on that sign's bar. The leaderboard only lists learners who switch it on in Edit profile, and shows only their name and best scores (the admin is never listed). The Sign library can be filtered by difficulty, category, language and practice status (Not started, Practising, or Mastered at a best score of 80% or more).

## Accounts

Sign-up asks for a name, username and password, plus an optional email address. **Edit profile** (in the profile menu) changes your name and email and lets you change your password; changing it signs you out on your other devices. Usernames can't be changed. If a session ends while the app is open (sessions last 7 days, and logging out in another tab ends it too), the app goes back to the sign-in page and says the session has ended.

**Forgot password** works for accounts that have an email address. This local demo doesn't send real email: the reset link is printed in the server's Terminal and added to `data/outbox.log` (ignored by Git). Each link works once, for 30 minutes, and resetting signs the account out everywhere. Links point at `http://localhost:5173` unless the `APP_URL` environment variable says otherwise.

## Admin

The server creates a built-in admin account on first start (username `admin`, password `admin`). This weak password is a deliberate choice for the local demo only and must be changed before the app is run anywhere other people can reach it. Signing in as admin shows an **Admin** page where you can add, edit, remove and restore signs, upload a reference video for a sign (the browser extracts the landmarks and checks their quality before saving), and see usage totals across learners. Removed signs are hidden from learners but their attempts are kept. If every sign is removed, Practice and the Sign library show "No signs are available yet" instead of a list. Uploaded videos are stored in `data/media/`, which is ignored by Git. The included `data/processed/starter.jsonl` is a small processed demo sample; the full Kaggle dataset is intentionally excluded.

## Run locally

```bash
npm install
npm run dev:full
```

Open `http://localhost:5173`.

`npm run dev:full` starts the Vite client on port `5173` and the API on port `3001`. If port `3001` is already in use, keep the existing API running and start only `npm run dev`.

Run the production build check with:

```bash
npm run build
```

Inspect the mounted Kaggle dataset without copying it into the project:

```bash
python scripts/inspect_kaggle_dataset.py /path/to/asl-signs --sign hello --sign thankyou --sign please --limit 3
```

Create a virtual environment and install dataset tooling with `pip install -r requirements-datasets.txt`.

Create a small normalized sample for a baseline:

```bash
python scripts/preprocess_kaggle_landmarks.py \
  /path/to/asl-signs \
  data/processed/starter.jsonl \
  --sign hello --sign thankyou --sign please --sign yes --sign no \
  --limit-per-participant 3
```

The output is JSONL and is ignored by Git. It contains hands and upper-body pose only; face landmarks are excluded from this first baseline to keep the feature size manageable.

## Dataset policy

Raw datasets and generated landmark files must not be committed to Git. Place temporary downloads under `data/raw/` and generated files under `data/processed/` or `data/landmarks/`. These paths are ignored by `.gitignore`.

The small `data/processed/starter.jsonl` demo fixture is the exception so a fresh clone can run the proof of concept. See [DATASET_ATTRIBUTION.md](DATASET_ATTRIBUTION.md).

The first supported dataset target is the Kaggle isolated ASL landmark corpus. MS-ASL videos and project-recorded examples may be added later, but their source, licence, sign-language variant, and preprocessing version must be recorded before use.

## Landmark contract

Every preprocessing pipeline must produce the same logical frame structure:

```json
{
  "frame": 12,
  "timestampMs": 400,
  "leftHand": [{ "x": 0.2, "y": 0.4, "z": 0.1, "visibility": 0.94 }],
  "rightHand": [{ "x": 0.5, "y": 0.4, "z": 0.1, "visibility": 0.91 }],
  "pose": [{ "x": 0.4, "y": 0.3, "z": 0.0, "visibility": 0.97 }]
}
```

Coordinates must be normalised consistently using the shoulder midpoint as the origin and shoulder width or torso size as the scale. Missing landmarks must retain a visibility mask; they must not be silently replaced with valid-looking zeros.

Each processed sample must retain its sign label, signer identifier when available, source dataset, licence, extraction model/version, frame rate, and preprocessing version. Evaluation splits must be signer-independent.

## Planned next ML slice

1. Inspect the downloaded Kaggle schema and class labels.
2. Select 10-20 signs with adequate examples.
3. Convert a small sample into the landmark contract above.
4. Train a signer-independent recognition baseline.
5. Add a separate comparison score for learner feedback.