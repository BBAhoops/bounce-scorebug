# Bounce Scorebug

Your own broadcast scoreboard overlay + phone scorekeeper, Bounce Prep branded.
Built Dec 16, 2026. Tested locally end-to-end (create game, PIN check, scoring,
clock, fouls, undo, live overlay sync). Not live on the internet yet — one
hosting signup step below makes it public.

## What it does
- **Overlay link** (public, transparent background): paste into OBS, Streamlabs,
  or Restream Studio as a Browser Source at 1920×1080. Slanted Bounce bug with
  both teams, score, period, game clock, shot clock, possession arrow, fouls,
  bonus, timeouts. Pregame / halftime / final / sponsor full-screen graphics.
- **Scorekeeper link** (private, 4-digit PIN): any phone, no app, no account.
  Big +1/+2/+3 buttons, fouls, timeouts, possession, clock start/pause/adjust,
  shot clock reset 30/20, period advance, undo, show/hide bug, team picker
  preloaded with all 12 Bounce Prep programs.
- **Live sync**: every tap appears on the overlay instantly.
- Collegiate format built in: 2 × 20-minute halves, 30-second shot clock
  (switchable to 4 × 10 quarters).

## Put it live (your one step — about 5 minutes)
1. Go to render.com and sign up (free). Use your own login — never share the
   password in chat.
2. New → Web Service → connect this code (upload the `bounce-scorebug` folder
   to a GitHub repo, or tell Rio and he'll walk you through it).
3. Render reads `render.yaml` automatically: free plan, start command
   `node server.js`. Click Deploy.
4. You get a public URL like `https://bounce-scorebug.onrender.com`.
   That's your permanent scorebug home — create a game there on game day.

Free-plan note: the service sleeps after ~15 minutes idle and takes ~30-60
seconds to wake on first load. Open it before tip-off, or upgrade to the
$7/month plan to keep it always awake.

## Game day
1. Open your scorebug URL → Create a Game. Note the PIN.
2. Copy the overlay link into OBS/Restream as a Browser Source.
3. Send the scorekeeper link + PIN to your score person (QR code is on the
   scorekeeper page for in-person handoff).
4. Pick the two teams, tap START CLOCK at tip. Done.

## Files
- `server.js` — zero-dependency Node server (state + live sync)
- `public/index.html` — create-a-game landing
- `public/overlay.html` — transparent broadcast overlay
- `public/score.html` — phone scorekeeper
- `render.yaml` — one-click Render deploy config
