import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const indexPath = path.join(__dirname, 'index.html');
const hlsScriptPath = path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

app.get('/vendor/hls.min.js', (_req, res) => {
  res.sendFile(hlsScriptPath);
});

// ──────────────────────────────────────────────
// Game Videos API (Steam Store trailers + YouTube search)
// ──────────────────────────────────────────────
const VIDEO_CACHE_TTL_MS = 20 * 60 * 1000;
const VIDEO_CACHE_MAX = 200;
const videoCache = new Map();

const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const STEAM_ID_RE = /^\d{1,10}$/;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const ROMAN_MAP = { ii: '2', iii: '3', iv: '4', vi: '6', vii: '7', viii: '8', ix: '9', xi: '11', xii: '12', xiii: '13', xiv: '14', xv: '15' };
const BAD_STEAM_WORDS = /\b(?:soundtrack|ost|artbook|demo|playtest|prologue|digital comic|season pass|expansion pass|dlc|upgrade|wallpaper|bundle|pack|mod|sdk|dedicated server|bonus content|pre[- ]?order|skin pack)\b/i;

function normalizeTitle(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[™®©]/g, '').toLowerCase();
  s = s.replace(/\b(?:[a-z]\.){2,}[a-z]?/g, m => m.replace(/\./g, ''));
  s = s.replace(/[\(\[]\s*(?:pc|steam|epic(?:\s+games)?|gog(?:\.com)?|windows|microsoft\s+store|xbox|mac|linux|digital|remastered|redux|goty|definitive|complete|ultimate|enhanced|19[7-9]\d|20[0-3]\d)\s*[\)\]]/gi, ' ');
  s = s.replace(/&/g, ' and ').replace(/['’`]/g, '');
  s = s.replace(/[:\-–—\/\\_.,!?()\[\]{}"+*#@~]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/^(?:the|a|an)\s+/, '');
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(/\s+(?:game of the year edition|game of the year|goty edition|goty|the final cut|final cut|directors? cut|definitive edition|definitive|complete edition|complete|ultimate edition|ultimate|gold edition|special edition|standard edition|enhanced edition|anniversary edition|legendary edition|royal edition|premium edition|deluxe edition|super deluxe edition|digital deluxe edition|digital deluxe|collectors? edition|remastered edition|remastered|remaster|redux|hd|4k|pc|windows|steam|gog|epic)$/i, '').trim();
  }
  const tokens = s.split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (ROMAN_MAP[tok]) tokens[i] = ROMAN_MAP[tok];
    else if (tok === 'v' && i > 0) tokens[i] = '5';
    else if (tok === 'x' && i > 0) tokens[i] = '10';
    else if (tok === 'i' && i > 0 && /^(?:part|chapter|episode|act|vol|volume)$/.test(tokens[i - 1])) tokens[i] = '1';
  }
  return tokens.join(' ').replace(/^(?:the|a|an)\s+/, '').trim();
}

function scoreSteamCandidate(queryRaw, queryNorm, item) {
  if (!item || !item.id || !item.name) return -9999;
  const candNorm = normalizeTitle(item.name);
  if (!candNorm) return -9999;
  let score = 0;
  if (candNorm === queryNorm) score += 1000;
  else if (candNorm.replace(/\s+/g, '') === queryNorm.replace(/\s+/g, '')) score += 920;
  else if (String(item.name).trim().toLowerCase() === queryRaw.trim().toLowerCase()) score += 950;
  else if (candNorm.startsWith(queryNorm + ' ')) {
    const rest = candNorm.slice(queryNorm.length + 1);
    // Avoid matching sequel numbers ("Hades II") when searching base game ("Hades")
    if (/^(?:\d+|ii|iii|iv|v|vi|vii|viii|ix|x)\b/.test(rest)) score -= 400;
    else score += 320;
  } else if (queryNorm.startsWith(candNorm + ' ') && candNorm.length >= 4) {
    score += 200;
  } else {
    const qTokens = new Set(queryNorm.split(' ').filter(Boolean));
    const cTokens = candNorm.split(' ').filter(Boolean);
    const hits = cTokens.filter(t => qTokens.has(t)).length;
    if (qTokens.size > 0 && hits === qTokens.size) {
      score += 260 - Math.max(0, cTokens.length - qTokens.size) * 40;
    } else if (hits > 0) {
      score += Math.round((hits / Math.max(1, qTokens.size)) * 180);
    }
  }
  if (BAD_STEAM_WORDS.test(item.name) && !BAD_STEAM_WORDS.test(queryRaw)) {
    score -= 600;
  }
  if (item.type && item.type !== 'app') score -= 400;
  return score;
}

function httpsUrl(u) {
  if (typeof u !== 'string') return '';
  const trimmed = u.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('http://')) return 'https://' + trimmed.slice(7);
  if (trimmed.startsWith('https://')) return trimmed;
  return '';
}

async function fetchSteamDetails(appId, lang = 'brazilian') {
  const url = `https://store.steampowered.com/api/appdetails?appids=${encodeURIComponent(appId)}&l=${lang}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  const entry = json?.[String(appId)];
  if (!entry?.success || !entry?.data) return null;
  return entry.data;
}

async function fetchSteamVideos(name, providedSteamId) {
  const queryNorm = normalizeTitle(name);
  let appId = STEAM_ID_RE.test(providedSteamId) ? providedSteamId : '';

  if (!appId && queryNorm) {
    const terms = [name.trim()];
    const cleanBase = name.replace(/\s*[\(\[].*?[\)\]]\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleanBase && cleanBase.toLowerCase() !== name.trim().toLowerCase()) terms.push(cleanBase);

    for (const term of terms) {
      const searchUrl = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=brazilian&cc=br`;
      const res = await fetch(searchUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) }).catch(() => null);
      if (!res?.ok) continue;
      const json = await res.json().catch(() => null);
      const items = Array.isArray(json?.items) ? json.items : [];
      if (!items.length) continue;
      const ranked = items
        .map(item => ({ item, score: scoreSteamCandidate(name, queryNorm, item) }))
        .sort((a, b) => b.score - a.score);
      if (ranked[0] && ranked[0].score >= 250) {
        appId = String(ranked[0].item.id);
        break;
      }
    }
  }

  if (!appId) return { appId: null, storeUrl: null, videos: [], description: '' };

  let data = await fetchSteamDetails(appId, 'brazilian').catch(() => null);
  if (!data || !Array.isArray(data.movies) || data.movies.length === 0) {
    const enData = await fetchSteamDetails(appId, 'english').catch(() => null);
    if (enData) {
      if (!data) data = enData;
      else if (Array.isArray(enData.movies) && enData.movies.length > 0) data.movies = enData.movies;
    }
  }

  const storeUrl = `https://store.steampowered.com/app/${appId}`;
  if (!data) return { appId, storeUrl, videos: [], description: '' };

  const movies = Array.isArray(data.movies) ? data.movies : [];
  const videos = movies
    .map(m => {
      const hlsUrl = httpsUrl(m?.hls_h264);
      const mp4Url = httpsUrl(m?.mp4?.max || m?.mp4?.['480']);
      const webmUrl = httpsUrl(m?.webm?.max || m?.webm?.['480']);
      if (!hlsUrl && !mp4Url && !webmUrl) return null;
      return {
        id: `steam-${m.id}`,
        provider: 'steam',
        category: 'steam',
        title: String(m.name || 'Trailer Steam').trim(),
        channel: data.name ? `${data.name} · Steam` : 'Steam',
        duration: '',
        views: '',
        thumbnail: httpsUrl(m.thumbnail),
        hlsUrl,
        mp4Url,
        webmUrl,
        highlight: m.highlight === true,
        url: storeUrl
      };
    })
    .filter(Boolean)
    .slice(0, 12);

  return {
    appId,
    appName: String(data.name || '').trim(),
    storeUrl,
    headerImage: httpsUrl(data.header_image),
    description: String(data.short_description || '').replace(/<[^>]+>/g, '').trim(),
    metacriticScore: Number.isFinite(Number(data?.metacritic?.score)) ? Number(data.metacritic.score) : null,
    videos
  };
}

function extractYtInitialData(html) {
  const patterns = [
    /var ytInitialData = (\{.*?\});<\/script>/s,
    /window\["ytInitialData"\] = (\{.*?\});<\/script>/s,
    /ytInitialData\s*=\s*(\{.*?\});\s*(?:var |window\.|<\/script>)/s
  ];
  for (const re of patterns) {
    const match = html.match(re);
    if (!match) continue;
    try {
      return JSON.parse(match[1]);
    } catch {
      continue;
    }
  }
  return null;
}

async function searchYouTubeVideos(query, category, limit = 8) {
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  const res = await fetch(searchUrl, {
    headers: {
      'User-Agent': UA,
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
    },
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) return [];
  const html = await res.text();
  const data = extractYtInitialData(html);
  if (!data) return [];

  const contents = data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
  const out = [];
  const seen = new Set();

  for (const sec of contents) {
    const items = sec?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const v = item?.videoRenderer;
      if (!v?.videoId || !YT_ID_RE.test(v.videoId) || seen.has(v.videoId)) continue;
      const title = v.title?.runs?.map(r => r.text).join('') || v.title?.simpleText || '';
      if (!title) continue;
      // Skip obvious vertical Shorts-only items lacking duration
      const duration = v.lengthText?.simpleText || '';
      const channel = v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || 'YouTube';
      const views = v.shortViewCountText?.simpleText || v.viewCountText?.simpleText || '';
      seen.add(v.videoId);
      out.push({
        id: v.videoId,
        provider: 'youtube',
        category,
        title: title.trim(),
        channel: channel.trim(),
        duration: duration.trim(),
        views: views.trim(),
        thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        embedUrl: `https://www.youtube-nocookie.com/embed/${v.videoId}?autoplay=1&rel=0`,
        url: `https://www.youtube.com/watch?v=${v.videoId}`
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

app.get('/api/game-videos', async (req, res) => {
  const rawName = String(req.query.name || '').trim().slice(0, 160);
  const rawSteamId = String(req.query.steamId || '').trim();
  const steamId = STEAM_ID_RE.test(rawSteamId) ? rawSteamId : '';

  if (!rawName) {
    return res.status(400).json({ error: 'Parâmetro "name" obrigatório.' });
  }

  const cacheKey = `${rawName.toLowerCase()}|${steamId}`;
  const cached = videoCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return res.json(cached.payload);
  }

  try {
    const cleanQuery = rawName.replace(/\s*[\(\[]\s*(?:pc|steam|epic|gog|windows)\s*[\)\]]\s*/gi, ' ').trim() || rawName;
    const [steamRes, ytTrailersRes, ytGameplayRes] = await Promise.allSettled([
      fetchSteamVideos(cleanQuery, steamId),
      searchYouTubeVideos(`${cleanQuery} official trailer`, 'trailer', 8),
      searchYouTubeVideos(`${cleanQuery} gameplay`, 'gameplay', 8)
    ]);

    const steamData = steamRes.status === 'fulfilled'
      ? steamRes.value
      : { appId: null, storeUrl: null, videos: [], description: '' };
    const trailers = ytTrailersRes.status === 'fulfilled' ? ytTrailersRes.value : [];
    const seenYt = new Set(trailers.map(v => v.id));
    const gameplay = (ytGameplayRes.status === 'fulfilled' ? ytGameplayRes.value : []).filter(v => !seenYt.has(v.id));

    const payload = {
      name: rawName,
      steam: steamData,
      youtube: {
        trailers,
        gameplay,
        searchUrl: `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQuery + ' trailer gameplay')}`
      },
      fetchedAt: Date.now()
    };

    if (videoCache.size >= VIDEO_CACHE_MAX) {
      const oldestKey = videoCache.keys().next().value;
      if (oldestKey) videoCache.delete(oldestKey);
    }
    videoCache.set(cacheKey, { expiresAt: Date.now() + VIDEO_CACHE_TTL_MS, payload });

    return res.json(payload);
  } catch (err) {
    console.error('Error fetching game videos:', err?.message || err);
    return res.status(502).json({ error: 'Não foi possível buscar vídeos agora.' });
  }
});

app.get('/', (_req, res) => {
  res.sendFile(indexPath);
});

app.get('/index.html', (_req, res) => {
  res.sendFile(indexPath);
});

app.use((req, res) => {
  if (req.method === 'GET' && !req.path.includes('.')) {
    return res.sendFile(indexPath);
  }
  return res.status(404).end();
});

app.listen(PORT, HOST, () => {
  console.log(`Playnite Web listening on http://${HOST}:${PORT}`);
});
