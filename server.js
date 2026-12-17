'use strict';
/* Bounce Scorebug — broadcast overlay + phone scorekeeper.
   Zero dependencies. Live sync via Server-Sent Events.
   Overlay:  /overlay/:id        (public, transparent — OBS/Restream browser source)
   Scorekeeper: /score/:id       (PIN-protected phone remote)
   Create:   POST /api/games     -> {id, pin, overlayUrl, scoreUrl} */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const games = new Map(); // id -> {state, clients:Set<res>}
let liveGameId = null;    // permanent /overlay/live follows this game

const TEAMS = [
  { name: 'Mack Attack Prep', logo: '/logos/mack-attack-prep.png', abbr: 'MACK', color: '#C8102E', division: 'Pacific' },
  { name: 'CSA Basketball Academy', logo: '/logos/csa.png', abbr: 'CSA', color: '#F5C400', division: 'Pacific' },
  { name: 'Da Trap Prep', logo: '/logos/da-trap-prep.png', abbr: 'TRAP', color: '#1B3A8C', division: 'Pacific' },
  { name: 'Perazen Elite', logo: '/logos/perazen-elite.png', abbr: 'PERA', color: '#6C2BD9', division: 'Pacific' },
  { name: 'IMPACT Basketball', logo: '/logos/impact.png', abbr: 'IMP', color: '#111111', division: 'Pacific' },
  { name: 'The Grind Academy', logo: '/logos/grind-academy.png', abbr: 'GRND', color: '#A6E22E', division: 'Pacific' },
  { name: 'Utah Prep Academy', logo: '/logos/utah-prep.png', abbr: 'UTAH', color: '#C6A227', division: 'Mountain' },
  { name: 'Layton Christian Academy', logo: '/logos/layton-christian.png', abbr: 'LCA', color: '#8C1D2F', division: 'Mountain' },
  { name: 'Hillcrest Prep', logo: '/logos/hillcrest-prep.png', abbr: 'HILL', color: '#2E7DE1', division: 'Mountain' },
  { name: 'Ascending Life', logo: '/logos/ascending-life.png', abbr: 'ALC', color: '#C6A227', division: 'Mountain' },
  { name: 'Elite Prep Panthers', logo: '/logos/elite-prep.png', abbr: 'ELP', color: '#C6A227', division: 'Mountain' },
  { name: 'Arizone Academy', logo: '/logos/arizone.png', abbr: 'ARIZ', color: '#16365C', division: 'Mountain' },
];

function newGame() {
  const id = crypto.randomBytes(4).toString('hex');
  const pin = String(crypto.randomInt(1000, 10000));
  const team = t => ({ name: t.name, abbr: t.abbr, color: t.color, logo: t.logo || '', score: 0, fouls: 0, timeouts: 4 });
  const state = {
    id, pin,
    home: team(TEAMS[4]), away: team(TEAMS[6]),
    format: 'halves',            // 'halves' (2x20 collegiate) | 'quarters' (4x10)
    period: 1,
    clock: { running: false, endsAt: null, remainingMs: 20 * 60 * 1000 },
    shot: { endsAt: null, remainingMs: 30 * 1000, length: 30 },
    possession: null,
    mode: 'pregame',             // pregame | live | timeout | halftime | final | sponsor
    bugVisible: true,
    sponsorText: 'BOUNCE PREP',
    history: [],
  };
  games.set(id, { state, clients: new Set() });
  liveGameId = id;
  return state;
}

function publicState(s) {
  const { pin, history, ...rest } = s;
  return { ...rest, serverNow: Date.now() };
}

function broadcast(g) {
  const data = `data: ${JSON.stringify(publicState(g.state))}\n\n`;
  for (const res of g.clients) { try { res.write(data); } catch (_) {} }
}

function snapshot(s) {
  s.history.push(JSON.stringify({
    home: s.home, away: s.away, period: s.period, possession: s.possession, mode: s.mode,
  }));
  if (s.history.length > 50) s.history.shift();
}

function periodLengthMs(s) { return (s.format === 'halves' ? 20 : 10) * 60 * 1000; }

function applyAction(s, a) {
  const now = Date.now();
  const team = a.team === 'away' ? s.away : s.home;
  switch (a.type) {
    case 'score': snapshot(s); team.score = Math.max(0, team.score + (a.delta | 0)); break;
    case 'foul': snapshot(s); team.fouls = Math.max(0, team.fouls + (a.delta | 0)); break;
    case 'timeout': snapshot(s); team.timeouts = Math.max(0, team.timeouts + (a.delta | 0)); break;
    case 'possession': s.possession = a.team || null; break;
    case 'clockStart':
      if (!s.clock.running) {
        s.clock.running = true;
        s.clock.endsAt = now + s.clock.remainingMs;
        s.shot.endsAt = now + s.shot.remainingMs;
        if (s.mode === 'pregame') s.mode = 'live';
      } break;
    case 'clockPause':
      if (s.clock.running) {
        s.clock.remainingMs = Math.max(0, s.clock.endsAt - now);
        s.shot.remainingMs = Math.max(0, (s.shot.endsAt || now) - now);
        s.clock.running = false; s.clock.endsAt = null; s.shot.endsAt = null;
      } break;
    case 'clockSet': {
      const ms = Math.max(0, Math.round(a.seconds * 1000));
      s.clock.remainingMs = ms;
      if (s.clock.running) s.clock.endsAt = now + ms;
    } break;
    case 'shotReset': {
      const sec = a.seconds || s.shot.length;
      s.shot.remainingMs = sec * 1000;
      if (s.clock.running) s.shot.endsAt = now + sec * 1000;
    } break;
    case 'shotLength': s.shot.length = a.seconds === 20 ? 20 : 30; break;
    case 'period': {
      snapshot(s);
      s.period = Math.max(1, a.period | 0);
      s.clock.running = false; s.clock.endsAt = null; s.shot.endsAt = null;
      s.clock.remainingMs = periodLengthMs(s);
      s.shot.remainingMs = s.shot.length * 1000;
      if (s.format === 'halves') { s.home.fouls = 0; s.away.fouls = 0; }
    } break;
    case 'format':
      s.format = a.format === 'quarters' ? 'quarters' : 'halves';
      s.period = 1; s.clock.remainingMs = periodLengthMs(s);
      s.clock.running = false; s.clock.endsAt = null;
      break;
    case 'mode': s.mode = a.mode; break;
    case 'bug': s.bugVisible = !!a.visible; break;
    case 'sponsor': s.sponsorText = String(a.text || '').slice(0, 60); break;
    case 'team': {
      const t = a.team === 'away' ? s.away : s.home;
      for (const k of ['name', 'abbr', 'color', 'logo'])
        if (typeof a[k] === 'string') t[k] = a[k].slice(0, k === 'logo' ? 300000 : 40);
    } break;
    case 'undo': {
      const prev = s.history.pop();
      if (prev) Object.assign(s, JSON.parse(prev));
    } break;
    case 'reset': {
      snapshot(s);
      for (const t of [s.home, s.away]) { t.score = 0; t.fouls = 0; t.timeouts = 4; }
      s.period = 1; s.mode = 'pregame'; s.possession = null;
      s.clock = { running: false, endsAt: null, remainingMs: periodLengthMs(s) };
      s.shot.remainingMs = s.shot.length * 1000; s.shot.endsAt = null;
    } break;
    default: return false;
  }
  return true;
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (_) { resolve({}); } });
  });
}

const PAGES = { '/': 'index.html', '/overlay': 'overlay.html', '/score': 'score.html' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (req.method === 'POST' && url.pathname === '/api/games') {
    const s = newGame();
    const base = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
    return send(res, 201, {
      id: s.id, pin: s.pin,
      overlayUrl: `${base}/overlay/${s.id}`,
      scoreUrl: `${base}/score/${s.id}`,
    });
  }
  if (url.pathname === '/api/teams') return send(res, 200, TEAMS);
  if (url.pathname === '/api/channel') return send(res, 200, { gameId: liveGameId });

  if (parts[0] === 'api' && parts[1] === 'games' && parts[2]) {
    const g = games.get(parts[2]);
    if (!g) return send(res, 404, { error: 'game not found' });
    if (parts[3] === 'state' && req.method === 'GET')
      return send(res, 200, publicState(g.state));
    if (parts[3] === 'events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      res.write(`data: ${JSON.stringify(publicState(g.state))}\n\n`);
      g.clients.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 25000);
      req.on('close', () => { clearInterval(ping); g.clients.delete(res); });
      return;
    }
    if (parts[3] === 'action' && req.method === 'POST') {
      const body = await readBody(req);
      if (String(body.pin || '') !== g.state.pin)
        return send(res, 403, { error: 'wrong PIN' });
      if (!applyAction(g.state, body.action || {}))
        return send(res, 400, { error: 'unknown action' });
      broadcast(g);
      return send(res, 200, publicState(g.state));
    }
  }

  if (parts[0] === 'logos' && parts[1] && /^[a-z0-9-]+\.png$/.test(parts[1])) {
    const candidates = [path.join(__dirname, 'logos', parts[1]), path.join(__dirname, parts[1])];
    const file = candidates.find(f => fs.existsSync(f));
    if (!file) return send(res, 404, { error: 'logo not found' });
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(file).pipe(res);
  }

  // Pages: /  /overlay/:id  /score/:id
  let page = null;
  if (url.pathname === '/') page = 'index.html';
  else if (parts[0] === 'overlay' && parts[1]) page = 'overlay.html';
  else if (parts[0] === 'score' && parts[1]) page = 'score.html';
  if (page) {
    const candidates = [path.join(__dirname, 'public', page), path.join(__dirname, page)];
    const file = candidates.find(f => fs.existsSync(f));
    if (!file) return send(res, 500, 'missing page', 'text/plain');
    return fs.readFile(file, 'utf8', (err, html) =>
      err ? send(res, 500, 'missing page', 'text/plain')
          : send(res, 200, html, 'text/html; charset=utf-8'));
  }
  send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => console.log(`Bounce Scorebug on :${PORT}`));
