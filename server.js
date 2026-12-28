'use strict';
/* Bounce Scorebug — broadcast overlay + phone scorekeeper.
   Zero dependencies. Live sync via Server-Sent Events.
   Overlay:  /overlay/:id        (public, transparent — OBS/Restream browser source)
   Scorekeeper: /score/:id       (PIN-protected phone remote)
   Create:   POST /api/games     -> {id, pin, overlayUrl, scoreUrl} */
const http = require('http');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const games = new Map(); // id -> {state, clients:Set<res>}
let liveGameId = null;
let ingestActive = false;   // director currently streaming to FB/YT
let bbaIngestActive = false; // director streaming to BBA TV itself (HLS render path)
let bbaGen = 0, directorLatency = 'low';
const hlsUrl = () => bbaIngestActive ? '/hls/' + bbaGen + '/live.m3u8' : null;
const LIVE_HLS_DIR = '/tmp/bbn-live'; // ephemeral HLS segments, never the persistent disk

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
    case 'scoreSet': snapshot(s); team.score = Math.max(0, a.value | 0); break;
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
  res.writeHead(code, { 'Content-Type': type,
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache', 'Expires': '0' });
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
  const mediaDir = () => { const d = fs.existsSync('/data') ? '/data/bbn-media' : '/tmp/bbn-media'; fs.mkdirSync(d,{recursive:true}); return d; };
  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const name = (url.searchParams.get('name')||'video.mp4').replace(/[^a-zA-Z0-9._-]/g,'_');
    const out = fs.createWriteStream(path.join(mediaDir(),name));
    let bytes = 0;
    req.on('data', c => { bytes += c.length; });
    req.on('error', () => { out.destroy(); send(res,500,{error:'upload interrupted'}); });
    out.on('error', () => send(res,500,{error:'could not save upload'}));
    req.pipe(out);
    out.on('finish',()=> bytes ? send(res,200,{ok:true,file:name,size:bytes}) : send(res,400,{error:'empty upload'}));
    return;
  }
  if (url.pathname === '/api/media' && req.method === 'GET') {
    const files = fs.readdirSync(mediaDir())
      .filter(n => /\.(mp4|mov|m4v|webm)$/i.test(n))
      .map(n => ({ name:n, size:fs.statSync(path.join(mediaDir(),n)).size }))
      .sort((a,b)=>a.name.localeCompare(b.name));
    return send(res, 200, { files });
  }
  // Highlights/intro MP4s in assets/ (deployed Dec 21, commit eca73a2 — kept so this deploy cannot regress them)
  if (parts[0] === 'assets' && parts[1] && /^[a-z0-9-]+\.mp4$/.test(parts[1])) {
    const file = [path.join(__dirname,'assets',parts[1]), path.join(__dirname,'public','assets',parts[1]), path.join(__dirname,parts[1])].find(f=>fs.existsSync(f));
    if (!file) return send(res,404,{error:'not found'});
    const size = fs.statSync(file).size, range = req.headers.range;
    if (range) {
      const [a,b] = range.replace('bytes=','').split('-');
      const start = parseInt(a)||0, end = b?Math.min(parseInt(b),size-1):size-1;
      res.writeHead(206,{'Content-Type':'video/mp4','Content-Range':`bytes ${start}-${end}/${size}`,'Accept-Ranges':'bytes','Content-Length':end-start+1});
      return fs.createReadStream(file,{start,end}).pipe(res);
    }
    res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':size,'Accept-Ranges':'bytes'});
    return fs.createReadStream(file).pipe(res);
  }
  if (parts[0]==='media' && parts[1]) {
    const f = path.join(fs.existsSync('/data') ? '/data/bbn-media' : '/tmp/bbn-media', parts[1].replace(/[^a-zA-Z0-9._-]/g,'_'));
    if (!fs.existsSync(f)) return send(res,404,{error:'not found'});
    const size = fs.statSync(f).size;
    const range = req.headers.range;
    if (range) {
      const [s,e] = range.replace('bytes=','').split('-');
      const start = parseInt(s)||0, end = e?parseInt(e):size-1;
      res.writeHead(206,{'Content-Type':'video/mp4','Content-Range':`bytes ${start}-${end}/${size}`,'Accept-Ranges':'bytes','Content-Length':end-start+1});
      return fs.createReadStream(f,{start,end}).pipe(res);
    }
    res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':size,'Accept-Ranges':'bytes'});
    return fs.createReadStream(f).pipe(res);
  }
  if (url.pathname === '/api/guide' && req.method === 'GET') return send(res, 200, { guide: global.__guide || [] });
  if (url.pathname === '/api/guide' && req.method === 'POST') {
    let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ global.__guide = (JSON.parse(b).guide||[]).slice(0,100); }catch(_){} send(res,200,{ok:true}); }); return;
  }
  if (url.pathname === '/api/channel') return send(res, 200, { gameId: liveGameId });
  if (url.pathname === '/api/ice') {
    // WebRTC ICE servers. STUN alone cannot cross symmetric NAT / carrier
    // NAT — a camera phone on cellular at a gym may never reach the Studio
    // phone directly, so a TURN relay is the game-day path. Preferred:
    // Cloudflare Realtime TURN — set CF_TURN_KEY_ID + CF_TURN_API_TOKEN in
    // Render env and short-lived credentials are generated + cached here
    // (the token never reaches a browser). Fallback: static TURN_URLS
    // (comma-separated) + TURN_USERNAME + TURN_CREDENTIAL. With neither
    // set, behavior is exactly as before: STUN only.
    const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
    let turn = false;
    const cfId = process.env.CF_TURN_KEY_ID, cfTok = process.env.CF_TURN_API_TOKEN;
    if (cfId && cfTok) {
      try {
        if (!global.__cfIce || global.__cfIce.exp < Date.now()) {
          const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' +
            encodeURIComponent(cfId) + '/credentials/generate-ice-servers', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + cfTok, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttl: 86400 }),
            signal: AbortSignal.timeout(5000),
          });
          if (!r.ok) throw new Error('cf turn ' + r.status);
          const j = await r.json();
          const list = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers].filter(Boolean);
          if (!list.length) throw new Error('cf turn empty');
          // Refresh at half-life so a game never starts on dying credentials.
          global.__cfIce = { list, exp: Date.now() + 12 * 3600 * 1000 };
        }
        iceServers.push(...global.__cfIce.list);
        turn = true;
      } catch (e) { console.error('TURN credential generation failed:', e.message); }
    }
    if (!turn) {
      const turnUrls = (process.env.TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
      if (turnUrls.length) {
        iceServers.push({ urls: turnUrls,
          username: process.env.TURN_USERNAME || '', credential: process.env.TURN_CREDENTIAL || '' });
        turn = true;
      }
    }
    return send(res, 200, { iceServers, turn });
  }
  if (url.pathname === '/api/speedtest' && req.method === 'POST') {
    let n=0; req.on('data',c=>{n+=c.length;}); req.on('end',()=>send(res,200,{ok:true,bytes:n})); return;
  }
  if (url.pathname === '/api/onair') {
    const g = liveGameId && games.get(liveGameId);
    const ch = url.searchParams.get('ch') || 'live';
    // BUG FIXED Dec 20: this used to return ingestActive (Facebook/YouTube
    // only), so a channel never knew Studio had gone live on BBA TV and
    // the loop kept playing. Director on-air state is authoritative now.
    return send(res, 200, {
      onAir: directorOnAir && viewerMatch(ch),
      directorOnAir, channel: directorChannel,
      hls: hlsUrl(), latency: directorLatency,
      game: g ? { away: g.state.away, home: g.state.home } : null });
  }
  if (parts[0] === 'hls' && /^\d+$/.test(parts[1]||'') && /^(live\.m3u8|seg\d+\.ts)$/.test(parts[2]||'')) {
    const f = path.join(LIVE_HLS_DIR + '-' + parts[1], parts[2]);
    if (!fs.existsSync(f)) return send(res, 404, { error: 'live not ready' });
    if (parts[2].endsWith('.m3u8')) {
      // ffmpeg writes TARGETDURATION:0 for 0.5s Low segments; native TV
      // HLS players can reject/stall on that. Spec value is ceil(max
      // EXTINF) = 1. Rewrite on serve.
      const body = fs.readFileSync(f, 'utf8')
        .replace(/#EXT-X-TARGETDURATION:0\b/, '#EXT-X-TARGETDURATION:1');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      return res.end(body);
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    return fs.createReadStream(f).pipe(res);
  }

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

  // Team/app logos PNG + guide channel logos SVG (vector rule Dec 27, 2026)
  if (parts[0] === 'logos' && parts[1] && /^[a-z0-9-]+\.(png|svg)$/.test(parts[1])) {
    const candidates = [path.join(__dirname, 'logos', parts[1]), path.join(__dirname, parts[1])];
    const file = candidates.find(f => fs.existsSync(f));
    if (!file) return send(res, 404, { error: 'logo not found' });
    const type = parts[1].endsWith('.svg') ? 'image/svg+xml' : 'image/png';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(file).pipe(res);
  }

  // Store product photos: /assets/<team>-<cat>.jpg (Association store)
  if (parts[0] === 'assets' && parts[1] && /^[a-z]+-[a-z]+\.jpg$/.test(parts[1])) {
    const candidates = [
      path.join(__dirname, 'assets', parts[1]),
      path.join(__dirname, 'public', 'assets', parts[1]),
      path.join(__dirname, parts[1])
    ];
    const file = candidates.find(f => fs.existsSync(f));
    if (!file) return send(res, 404, { error: 'photo not found' });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(file).pipe(res);
  }


  // Separate installable apps per channel
  const APPS = {
    '/app/bba-tv': { name:'BBA TV Live', short:'BBA TV', start:'/app/bba-tv', ch:'live', icon:'app-bba-tv' },
    '/app/bounce-prep': { name:'Bounce Prep TV', short:'Bounce Prep', start:'/app/bounce-prep', ch:'prep', icon:'app-bounce-prep' },
    '/app/association': { name:'The Association TV', short:'Association', start:'/app/association', ch:'assoc', icon:'app-association' }
  };
  // The other four pages install separately too (own name/icon/start page)
  const SITE_APPS = {
    '/': { name:'BBA Network', short:'BBA Network', start:'/', manifest:'/app/network/manifest.json', icon:'app-network' },
    '/prep': { name:'Bounce Prep Site', short:'Prep Site', start:'/prep', manifest:'/app/prep-site/manifest.json', icon:'app-prep-site' },
    '/association': { name:'The Association Site', short:'Assoc Site', start:'/association', manifest:'/app/association-site/manifest.json', icon:'app-association-site' },
    '/scorekeepers': { name:'BBN Scorekeepers', short:'Scorekeepers', start:'/scorekeepers', manifest:'/app/scorekeepers/manifest.json', icon:'app-scorekeepers' },
    '/live': { name:'BBA Studio', short:'Studio', start:'/live', manifest:'/app/studio/manifest.json', icon:'app-studio' },
    '/camera': { name:'BBA Camera Angle', short:'Camera', start:'/camera', manifest:'/app/camera/manifest.json', icon:'app-camera' }
  };
  const siteApp = Object.values(SITE_APPS).find(a => a.manifest === url.pathname);
  if (siteApp) return send(res, 200, JSON.stringify({
    name: siteApp.name, short_name: siteApp.short, start_url: siteApp.start, scope: siteApp.start, id: siteApp.start,
    display: 'standalone', background_color: '#070708', theme_color: '#070708',
    icons: [{ src:'/logos/'+siteApp.icon+'-180.png', sizes:'180x180', type:'image/png' },
            { src:'/logos/'+siteApp.icon+'.png', sizes:'512x512', type:'image/png' }]
  }), 'application/manifest+json');
  if (url.pathname.startsWith('/app/') && url.pathname.endsWith('/manifest.json')) {
    const app = APPS[url.pathname.replace('/manifest.json','')];
    if (app) return send(res, 200, JSON.stringify({
      name: app.name, short_name: app.short, start_url: app.start, scope: app.start, id: app.start,
      display: 'standalone', background_color: '#070708', theme_color: '#070708',
      icons: [{ src:'/logos/'+app.icon+'-180.png', sizes:'180x180', type:'image/png' },
              { src:'/logos/'+app.icon+'.png', sizes:'512x512', type:'image/png' }]
    }), 'application/manifest+json');
  }
  if (APPS[url.pathname]) {
    const app = APPS[url.pathname];
    const file = [path.join(__dirname,'public','channel.html'), path.join(__dirname,'channel.html')].find(f=>fs.existsSync(f));
    return fs.readFile(file,'utf8',(err,html)=>{
      if (err) return send(res,500,'missing page','text/plain');
      html = html.replace('<link rel="manifest" href="/manifest.json">','')
        .replace('<link rel="apple-touch-icon" href="/logos/bbn-180.png">','')
        .replace('<title>', '<link rel="manifest" href="'+app.start+'/manifest.json">'
        + '<meta name="apple-mobile-web-app-capable" content="yes">'
        + '<meta name="apple-mobile-web-app-title" content="'+app.short+'">'
        + '<link rel="apple-touch-icon" href="/logos/'+app.icon+'-180.png"><title>')
        .replace(/<title>[^<]*<\/title>/, '<title>'+app.name+'</title>')
        .replace("new URLSearchParams(location.search).get('ch')", "'"+app.ch+"'");
      send(res,200,html,'text/html; charset=utf-8');
    });
  }

  // Pages: /  /overlay/:id  /score/:id
  let page = null;
  if (url.pathname === '/') page = 'channels.html';
  else if (url.pathname === '/scorekeepers') page = 'scorekeepers.html';
  else if (url.pathname === '/live') page = 'live.html';
  else if (url.pathname === '/camera') page = 'camera.html';
  else if (url.pathname === '/manifest.json') page = 'manifest.json';
  else if (url.pathname === '/channel') page = 'channel.html';
  else if (url.pathname === '/network') page = 'network.html';
  else if (/^\/association\/(empire|sabers|kings|outlaws|current|pride)-uniforms$/.test(url.pathname)) page = 'uniforms-' + url.pathname.split('/')[2].split('-')[0] + '.html';
  else if (url.pathname === '/prep' || url.pathname === '/bounceprep') page = 'prep.html';
  else if (url.pathname === '/bbaassociationforthebouncebasketballassociation' || url.pathname === '/association' || url.pathname === '/bba') page = 'association.html';
  else if (parts[0] === 'overlay' && parts[1]) page = 'overlay.html';
  else if (parts[0] === 'score' && parts[1]) page = 'score.html';
  if (page) {
    const candidates = [path.join(__dirname, 'public', page), path.join(__dirname, page)];
    const file = candidates.find(f => fs.existsSync(f));
    if (!file) return send(res, 500, 'missing page', 'text/plain');
    return fs.readFile(file, 'utf8', (err, html) => {
      if (err) return send(res, 500, 'missing page', 'text/plain');
      const install = SITE_APPS[url.pathname];
      if (install) {
        html = html
          .replace(/<link[^>]*rel="manifest"[^>]*>/gi, '')
          .replace(/<link[^>]*rel="apple-touch-icon"[^>]*>/gi, '')
          .replace(/<meta[^>]*name="apple-mobile-web-app-title"[^>]*>/gi, '')
          .replace('</head>', '<link rel="manifest" href="'+install.manifest+'">'
            + '<meta name="apple-mobile-web-app-capable" content="yes">'
            + '<meta name="apple-mobile-web-app-title" content="'+install.short+'">'
            + '<link rel="apple-touch-icon" href="/logos/'+install.icon+'-180.png"></head>');
      }
      send(res, 200, html, 'text/html; charset=utf-8');
    });
  }
  send(res, 404, { error: 'not found' });
});


// ---- BBN Go Live: multi-camera director + ingest to Facebook/YouTube ----
const FFMPEG = (() => { try { return require('ffmpeg-static'); } catch (_) { return 'ffmpeg'; } })();
const RTMP = {
  youtube: key => process.env.RTMP_YOUTUBE || ('rtmp://a.rtmp.youtube.com/live2/' + key),
  facebook: key => process.env.RTMP_FACEBOOK || ('rtmps://live-api-s.facebook.com:443/rtmp/' + key)
};
const wss = new WebSocketServer({ noServer: true });
let director = null;              // director WebSocket
let directorChannel = 'live';     // live | prep | assoc — feed airs on that channel + Live
let directorOnAir = false;        // standby until the director taps GO LIVE ON BBA TV
const viewerMatch = ch => directorChannel.endsWith('-only')
  ? ch === directorChannel.replace('-only','')
  : (ch === 'live' || ch === directorChannel);
const cameras = new Map();
const viewers = new Map();        // id -> {ws, name}
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ingest' && url.pathname !== '/signal') return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws =>
    url.pathname === '/ingest' ? ingest(ws, url) : signal(ws));
});
function broadcastOnAir() {
  for (const v of viewers.values()) if (v.ws.readyState === 1)
    v.ws.send(JSON.stringify({ type: 'onair',
      onAir: directorOnAir && viewerMatch(v.channel), channel: directorChannel,
      hls: hlsUrl(), latency: directorLatency }));
}
function signal(ws) {
  let me = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (m.type === 'hello' && m.role === 'director') {
      director = ws; me = { role: 'director' };
      if (m.channel) directorChannel = m.channel;
      directorOnAir = m.onAir === true;
      for (const [id, c] of cameras) ws.send(JSON.stringify({ type: 'camera-joined', id, name: c.name }));
      if (directorOnAir) for (const [id, v] of viewers) if (viewerMatch(v.channel))
        ws.send(JSON.stringify({ type: 'viewer-joined', id }));
      broadcastOnAir();
    } else if (m.type === 'set-channel' && me && me.role === 'director') {
      directorChannel = m.channel || 'live';
      broadcastOnAir();
      if (directorOnAir) for (const [id, v] of viewers)
        ws.send(JSON.stringify({ type: viewerMatch(v.channel) ? 'viewer-joined' : 'viewer-left', id }));
    } else if (m.type === 'set-onair' && me && me.role === 'director') {
      directorOnAir = m.onAir === true;
      broadcastOnAir();
      for (const [id, v] of viewers)
        ws.send(JSON.stringify({ type: (directorOnAir && viewerMatch(v.channel)) ? 'viewer-joined' : 'viewer-left', id }));
    } else if (m.type === 'set-latency' && me && me.role === 'director') {
      if (['low','balanced','stable'].includes(m.latency)) directorLatency = m.latency;
      broadcastOnAir();
    } else if (m.type === 'hello' && m.role === 'camera') {
      me = { role: 'camera', id: m.id };
      cameras.set(m.id, { ws, name: m.name || 'Camera' });
      if (director && director.readyState === 1)
        director.send(JSON.stringify({ type: 'camera-joined', id: m.id, name: m.name || 'Camera' }));
    } else if (m.type === 'hello' && m.role === 'viewer') {
      me = { role: 'viewer', id: m.id };
      viewers.set(m.id, { ws, channel: m.channel || 'live' });
      ws.send(JSON.stringify({ type: 'onair',
        onAir: directorOnAir && viewerMatch(m.channel || 'live'),
        channel: directorChannel, hls: hlsUrl(), latency: directorLatency }));
      if (director && director.readyState === 1 && directorOnAir && viewerMatch(m.channel || 'live'))
        director.send(JSON.stringify({ type: 'viewer-joined', id: m.id }));
    } else if (m.type === 'viewer-retry' && me && me.role === 'viewer') {
      // TV WebRTC failed (ICE): ask the director for a fresh offer instead
      // of silently staying on delayed HLS forever.
      if (director && director.readyState === 1 && directorOnAir && viewerMatch(viewers.get(me.id)?.channel || 'live'))
        director.send(JSON.stringify({ type: 'viewer-joined', id: me.id }));
    } else if (m.to === 'director') {
      if (director && director.readyState === 1) director.send(JSON.stringify(m));
    } else if (m.to && cameras.has(m.to)) {
      const c = cameras.get(m.to);
      if (c.ws.readyState === 1) c.ws.send(JSON.stringify(m));
    } else if (m.to && viewers.has(m.to)) {
      const c = viewers.get(m.to);
      if (c.ws.readyState === 1) c.ws.send(JSON.stringify(m));
    } else if (m.type === 'tally') {
      for (const c of cameras.values()) if (c.ws.readyState === 1) c.ws.send(JSON.stringify(m));
    }
  });
  ws.on('close', () => {
    if (!me) return;
    if (me.role === 'director' && director === ws) { director = null; directorOnAir = false; broadcastOnAir(); }
    if (me.role === 'viewer') {
      // Identity guard: a stale socket closing must not delete the
      // fresh socket that re-registered under the same id (reconnect
      // race — same for cameras below).
      const cur = viewers.get(me.id);
      if (cur && cur.ws === ws) {
        viewers.delete(me.id);
        if (director && director.readyState === 1)
          director.send(JSON.stringify({ type: 'viewer-left', id: me.id }));
      }
    }
    if (me.role === 'camera') {
      const cur = cameras.get(me.id);
      if (cur && cur.ws === ws) {
        cameras.delete(me.id);
        if (director && director.readyState === 1)
          director.send(JSON.stringify({ type: 'camera-left', id: me.id }));
      }
    }
  });
}
function ingest(ws, url) {
  const dest = url.searchParams.get('dest');
  const key = (url.searchParams.get('key') || '').trim();
  const mime = url.searchParams.get('mime') || '';
  const isBba = dest === 'bba'; // BBA TV itself: render to HLS every TV/phone can play
  if (!isBba && (!RTMP[dest] || !key)) { ws.send(JSON.stringify({ error: 'Missing destination or stream key.' })); return ws.close(); }
  const isMp4 = mime.includes('mp4');
  let args;
  const gen = parseInt(url.searchParams.get('gen') || '0', 10) || 0;
  if (isBba) {
    // Seamless quality/latency handoff: each generation renders to its
    // own HLS dir; viewers switch playlist, on-air never drops.
    if (gen >= bbaGen) bbaGen = gen;
    const seg = Math.min(4, Math.max(0.5, parseFloat(url.searchParams.get('seg')) || 1));
    const vbps = Math.min(8000, Math.max(800, Math.round((parseInt(url.searchParams.get('vbps'),10)||3500000)/1000)));
    const dir = LIVE_HLS_DIR + '-' + gen;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
    // Low delay: short segments (1s Low), 1s keyframes, zerolatency.
    // ffmpeg's HLS muxer has no LL-HLS parts, so segment length is the
    // floor; WebRTC race on the channel beats it where it connects.
    // Delay floor cuts (Dec 20 #2): probe almost nothing (default probe
    // can hold seconds of pipe input before first output), 0.25s VBV,
    // no mux delay, short playlist window so players cannot start far
    // behind. Segment length (0.5s Low) is still the HLS floor — the
    // ffmpeg HLS muxer has no LL-HLS parts.
    args = ['-hide_banner', '-loglevel', 'error',
      '-fflags', 'nobuffer', '-flags', 'low_delay',
      '-probesize', '65536', '-analyzeduration', '100000', '-i', 'pipe:0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-x264-params', 'rc-lookahead=0:sync-lookahead=0:bframes=0',
      '-b:v', vbps + 'k', '-maxrate', vbps + 'k', '-bufsize', Math.round(vbps/4) + 'k',
      '-pix_fmt', 'yuv420p', '-g', String(Math.max(15, Math.round(seg*30))),
      '-keyint_min', String(Math.max(15, Math.round(seg*30))), '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-af', 'aresample=async=1',
      '-muxdelay', '0', '-muxpreload', '0',
      '-f', 'hls', '-hls_time', String(seg),
      '-hls_list_size', String(Math.max(5, Math.round(8/seg))),
      '-hls_flags', 'delete_segments+omit_endlist+independent_segments+temp_file',
      '-hls_segment_filename', path.join(dir, 'seg%d.ts'),
      path.join(dir, 'live.m3u8')];
  } else {
    args = ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
      ...(isMp4 ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '3000k', '-pix_fmt', 'yuv420p']),
      '-c:a', 'aac', '-b:a', '128k', '-f', 'flv', RTMP[dest](key)];
  }
  const ff = spawn(FFMPEG, args);
  let err = '';
  ff.stderr.on('data', d => { err = (err + d).slice(-500); });
  ff.on('error', () => { try { ws.send(JSON.stringify({ error: 'Streaming engine unavailable on server.' })); } catch (_) {} ws.close(); });
  ff.on('close', code => {
    if (code && ws.readyState === 1) {
      const bad = /403|404|invalid|denied|auth/i.test(err);
      try { ws.send(JSON.stringify({ error: bad
        ? 'Platform rejected the stream - check your stream key and that live is enabled.'
        : 'Stream ended on the server. Tap GO LIVE to restart.' })); } catch (_) {}
    }
    ws.close();
  });
  ws.on('message', data => { if (ff.stdin.writable) ff.stdin.write(data); });
  ws.on('close', () => {
    if (isBba) { if (gen === bbaGen) { bbaIngestActive = false; broadcastOnAir(); } } else ingestActive = false;
    try { ff.stdin.end(); } catch (_) {} setTimeout(() => ff.kill('SIGKILL'), 3000);
  });
  if (isBba) { bbaIngestActive = true; broadcastOnAir(); } else ingestActive = true;
  console.log('ingest start', dest, isMp4 ? 'mp4-copy' : 'webm-transcode');
}

server.listen(PORT, () => console.log(`Bounce Scorebug on :${PORT}`));
