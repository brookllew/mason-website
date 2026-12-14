const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');

// --- WordPress origin ---
// The new static site owns ~12 routes. WordPress still owns everything else:
// 400+ blog posts (canonical at ROOT-level slugs, e.g. /roas-is-killing-your-growth/),
// category/tag/author/date archives, wp-admin, media. So anything this server doesn't
// explicitly serve or redirect falls through to WordPress — nothing that works today breaks.
const WP_ORIGIN_HOST = process.env.WP_ORIGIN_HOST || 'masondevtrns.wpengine.com';
// Host header sent upstream so WordPress emits masoninteractive.com URLs (no canonical redirect loop).
const PUBLIC_HOST = process.env.PUBLIC_HOST || 'masoninteractive.com';

// Paths that must ALWAYS go to WordPress, even if a same-named static file exists.
// (e.g. /blog/ — we ship a design mockup at public/blog.html that must never be served.)
const WP_PREFIXES = [
  '/blog', '/wp-content', '/wp-includes', '/wp-admin', '/wp-json',
  '/wp-login.php', '/wp-cron.php', '/xmlrpc.php',
  '/feed', '/category', '/tag', '/author', '/comments',
];

// Retired URLs from the old site -> where they live now. Prefix match: an entry also
// covers its children (/case-studies/floof/ -> /work/). Longest match wins, so
// /our-offerings/creative-portfolio beats /our-offerings.
const REDIRECTS = {
  '/our-offerings/creative-portfolio': '/creative-portfolio/',
  '/creative-portfolio-v2': '/creative-portfolio/', // review URL shared in Slack, Nov 2026
  '/our-offerings': '/services/',
  '/case-studies': '/work/',
  '/our-approach': '/about/',
  '/our-team': '/about/',
  '/our-mission': '/about/',
  '/our-clients': '/about/',
  '/full-service-partner': '/about/',
  '/resources': '/blog/',
  '/webinars': '/blog/',
  '/beauty': '/ecommerce/',
  '/fashion': '/ecommerce/',
  '/cpg': '/ecommerce/',
  '/lifestyle': '/ecommerce/',
  '/b2b': '/higher-education/',
  '/education': '/higher-education/',
  '/institutional-growth': '/higher-education/',
  '/work-with-us': '/lets-talk/',
  '/contact-us': '/lets-talk/',
  '/hire-us': '/lets-talk/',
  '/free-marketing-analysis': '/see-the-ai/',
};

const MIME = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown',
};

function isWordPressPath(p) {
  if (/^\/\d{4}\//.test(p)) return true; // date archives: /2024/12/09/post-title/
  return WP_PREFIXES.some((pre) => p === pre || p.startsWith(pre + '/'));
}

// Longest-prefix match against REDIRECTS. Returns the new path, or null.
function redirectFor(p) {
  const bare = p.replace(/\/$/, '') || '/';
  let best = null;
  for (const from of Object.keys(REDIRECTS)) {
    if (bare === from || bare.startsWith(from + '/')) {
      if (!best || from.length > best.length) best = from;
    }
  }
  return best ? REDIRECTS[best] : null;
}

// Resolve a request path to a real file under public/, or null if we don't own it.
function resolveStatic(p) {
  let u = p;
  if (u === '/') u = '/index.html';
  else if (!path.extname(u)) {
    const clean = u.replace(/\/$/, '');
    if (fs.existsSync(path.join(PUBLIC, clean + '.html'))) u = clean + '.html';
    else if (fs.existsSync(path.join(PUBLIC, clean, 'index.html'))) u = clean + '/index.html';
    else return null;
  }
  const filePath = path.join(PUBLIC, u);
  if (!filePath.startsWith(PUBLIC)) return null; // block path traversal
  try {
    return fs.statSync(filePath).isFile() ? filePath : null;
  } catch (e) {
    return null;
  }
}

// WordPress's Site Address is the apex (masoninteractive.com), so it stamps every
// URL it emits — canonicals, menu/post links, redirect Locations — as apex. But the
// apex only forwards its ROOT (GoDaddy forwarding), so every apex deep path 404s.
// We can't ask WP as www instead (it 301s www->apex, causing a redirect loop), so we
// keep asking as apex and rewrite apex -> www on the way out. The match is on
// `//masoninteractive.com`, which never touches an already-correct `//www.masoninteractive.com`.
// JSON responses (e.g. the Ajax Load More blog list) escape the slashes as `\/\/`, so match both.
function rewriteApexToWww(s) {
  return s.replace(/(\\?\/\\?\/)masoninteractive\.com/g, '$1www.masoninteractive.com');
}

function proxyToWordPress(req, res) {
  const headers = Object.assign({}, req.headers, {
    host: PUBLIC_HOST,
    'x-forwarded-host': PUBLIC_HOST,
    'x-forwarded-proto': 'https',
  });
  delete headers['accept-encoding']; // force identity so we can rewrite the body

  const upstream = https.request({
    hostname: WP_ORIGIN_HOST,
    servername: WP_ORIGIN_HOST,
    port: 443,
    method: req.method,
    path: req.url, // preserve full path + query string
    headers,
  }, (up) => {
    const outHeaders = Object.assign({}, up.headers);
    // A redirect to an apex deep path would 404 — send the browser to www instead.
    if (outHeaders.location) outHeaders.location = rewriteApexToWww(String(outHeaders.location));

    const ctype = String(up.headers['content-type'] || '');
    const isText = /text\/html|text\/css|javascript|application\/json|\bxml\b|text\/plain/i.test(ctype);
    if (!isText) {
      res.writeHead(up.statusCode, outHeaders); // stream binary (images, video) untouched
      return up.pipe(res);
    }

    // Buffer text so we can rewrite every apex link WordPress emitted, then resize.
    const chunks = [];
    up.on('data', (c) => chunks.push(c));
    up.on('end', () => {
      const body = Buffer.from(rewriteApexToWww(Buffer.concat(chunks).toString('utf8')), 'utf8');
      delete outHeaders['content-encoding'];
      delete outHeaders['transfer-encoding'];
      outHeaders['content-length'] = Buffer.byteLength(body);
      res.writeHead(up.statusCode, outHeaders);
      res.end(body);
    });
  });
  upstream.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'text/html' });
    res.end('<h1>502</h1><p>Temporarily unavailable.</p>');
  });
  req.pipe(upstream);
}

// --- Private proposal pages: Slack ping when one is opened ---
// The page itself sends a beacon from JS, so link previewers (Slack, iMessage,
// Gmail scanners) that fetch the HTML but never run scripts don't trigger it.
const PROPOSALS = {
  '/f116d58c4b1a394cb2efa98c': 'SNHU Professional Skills proposal',
  '/4288b5cffd1024eddbd177c5': 'SNHU Professional Skills proposal (revised, FDE launch)',
  '/97366350eb26e9565ff6af0d': 'Pacific Cotton (SWAASA) go-to-market proposal',
  '/f5bbc3a9ee070aa3febc5099': 'sensea US launch proposal',
  '/acbe5ae9854d19f0ba6f6cb3': 'ROAM Luggage creative plan',
  '/63b9abf5c7f066a098a8ed46': 'ESQUE/BY growth plan',
  '/01bd83193215cf297a6c8e0d': '3ZRO go-to-market plan',
  '/09f7a583075d67c9e4f3a78e': '3ZRO go-to-market plan (Ben original)',
  '/81453857b7e24d8d679b817e': 'DUS Padel local search + partner plan',
};
const ALERT_CHANNEL = process.env.PROPOSAL_ALERT_CHANNEL || 'UJFBER41Y'; // Brook (DM)
const recentOpens = new Map(); // ip|page -> last ping time; one ping per 30 min

function deviceOf(ua) {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return 'unknown device';
}

function pingSlack(text) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) return console.log('[proposal-open] no SLACK_BOT_TOKEN:', text);
  const body = JSON.stringify({ channel: ALERT_CHANNEL, text });
  const r = https.request({
    hostname: 'slack.com', path: '/api/chat.postMessage', method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${token}`, 'Content-Length': Buffer.byteLength(body) },
  }, (up) => {
    let out = '';
    up.on('data', (c) => (out += c));
    up.on('end', () => { try { if (!JSON.parse(out).ok) console.log('[proposal-open] slack error:', out); } catch (e) { console.log('[proposal-open] slack bad response'); } });
  });
  r.on('error', (e) => console.log('[proposal-open] slack request failed:', e.message));
  r.end(body);
}

function handleProposalOpen(req, res) {
  let raw = '';
  req.on('data', (c) => { if (raw.length < 2000) raw += c; });
  req.on('end', () => {
    res.writeHead(204);
    res.end();
    let d = {};
    try { d = JSON.parse(raw); } catch (e) { return; }
    const page = String(d.p || '').replace(/\.html$/, '').replace(/\/$/, '');
    const label = PROPOSALS[page];
    if (!label) return;
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const key = ip + '|' + page;
    const now = Date.now();
    if (recentOpens.has(key) && now - recentOpens.get(key) < 30 * 60 * 1000) return;
    recentOpens.set(key, now);
    const time = new Date().toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' });
    const pick = String(d.pick || '').slice(0, 80);
    const how = pick ? ` from a shared plan link (Tier ${pick.charAt(0).toUpperCase()})` : '';
    pingSlack(`:eyes: ${label} opened${how} · ${time} ET · ${deviceOf(String(req.headers['user-agent'] || ''))}`);
  });
}

http.createServer((req, res) => {
  let url = req.url.split('?')[0];
  try { url = decodeURIComponent(url); } catch (e) { /* leave url as-is on malformed input */ }

  if (req.method === 'POST' && url === '/api/proposal-open') return handleProposalOpen(req, res);

  // 1. Paths WordPress always owns (blog index, archives, wp-admin, media).
  if (WP_ORIGIN_HOST && isWordPressPath(url)) {
    return proxyToWordPress(req, res);
  }

  // 2. Retired URLs -> 301 to their new home (preserves SEO + live ad/email links).
  const dest = redirectFor(url);
  if (dest) {
    res.writeHead(301, { Location: dest });
    return res.end();
  }

  // 3. Pages the new site owns.
  const filePath = resolveStatic(url);
  if (filePath) {
    const contentType = MIME[path.extname(filePath)] || 'application/octet-stream';
    // Video needs byte-range support or iOS Safari refuses to play it.
    if (contentType.startsWith('video/')) {
      const size = fs.statSync(filePath).size;
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && (m[1] || m[2])) {
        let start = m[1] ? parseInt(m[1], 10) : size - parseInt(m[2], 10);
        let end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
        if (start < 0) start = 0;
        if (start > end || start >= size) {
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          return res.end();
        }
        res.writeHead(206, {
          'Content-Type': contentType,
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
        });
        return fs.createReadStream(filePath, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': size, 'Accept-Ranges': 'bytes' });
      return fs.createReadStream(filePath).pipe(res);
    }
    return fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/html' });
        return res.end('<h1>500</h1>');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    });
  }

  // 3b. Safety net: an unmatched /work/<slug> (retired case-study URL) 301s to the
  //     Work grid instead of falling through to a WordPress 404.
  if (/^\/work\/.+/.test(url)) {
    res.writeHead(301, { Location: '/work/' });
    return res.end();
  }

  // 4. Everything else is still WordPress's: root-level blog posts, old pages,
  //    anything we forgot. WP answers it (or serves its own 404).
  if (WP_ORIGIN_HOST) {
    return proxyToWordPress(req, res);
  }

  res.writeHead(404, { 'Content-Type': 'text/html' });
  res.end('<h1>404</h1>');
}).listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
