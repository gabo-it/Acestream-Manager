const { Readable } = require('stream');
const { getSetting } = require('./db');
const { getEngineParams, getEngineBaseUrl } = require('./engineConfig');

// mpegts.js/hls.js girano nel browser e usano fetch() per leggere lo
// stream: sono soggetti a CORS. acexy e l'engine non mandano header
// Access-Control-Allow-Origin, quindi il browser blocca queste richieste
// anche quando l'URL diretto funziona benissimo se navigato direttamente
// (la navigazione del browser non passa da CORS, fetch() sì). Questo
// modulo fa da proxy same-origin: il browser parla solo con la webui,
// che a sua volta inoltra la richiesta ad acexy/engine lato server
// (le richieste server-to-server non sono soggette a CORS).

function pipeUpstream(upstream, res) {
  res.status(upstream.status);
  const contentType = upstream.headers.get('content-type');
  if (contentType) res.setHeader('Content-Type', contentType);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache');
  if (!upstream.body) return res.end();

  const nodeStream = Readable.fromWeb(upstream.body);
  // Senza questo handler, un errore sullo stream in pipe (es. connessione
  // interrotta a metà) può propagarsi come eccezione non gestita e mandare
  // in crash l'intero processo Node — non solo questa richiesta. Con retry
  // ravvicinati lato client (player web), più richieste sovrapposte
  // aumentano la probabilità che questo capiti.
  //
  // Una disconnessione client (tab chiusa, player che passa a un altro
  // canale) è normale amministrazione, non un problema — la logghiamo
  // solo su console (visibile in "docker compose logs" per debug) senza
  // farla comparire nel widget "Recent issues" della Dashboard, che
  // altrimenti si riempirebbe di rumore non azionabile. Solo un errore
  // davvero inatteso finisce lì.
  function isBenignDisconnect(err) {
    return err.name === 'AbortError' || /aborted|ECONNRESET|EPIPE/i.test(err.message || '');
  }
  nodeStream.on('error', (err) => {
    if (isBenignDisconnect(err)) {
      console.log('[stream-proxy] client disconnected:', err.message);
    } else {
      console.error('[stream-proxy] error piping stream:', err.message);
    }
    if (!res.writableEnded) res.end();
  });
  res.on('error', (err) => {
    if (isBenignDisconnect(err)) {
      console.log('[stream-proxy] client disconnected:', err.message);
    } else {
      console.error('[stream-proxy] response error:', err.message);
    }
    nodeStream.destroy();
  });
  nodeStream.pipe(res);
}

// Proxy per lo stream MPEG-TS (via l'engine di riproduzione HTTP
// configurato) — usato dal player web come sorgente per mpegts.js al
// posto dell'URL diretto. Campo separato da acexy_base_url (usato dalla
// playlist M3U/VLC/AcePlayer): un client esterno diretto sull'engine nudo
// e il player web con i suoi retry ravvicinati hanno esigenze diverse —
// forzarli sullo stesso URL può creare conflitti se quell'URL punta a un
// engine senza multiplexing multi-client.
async function proxyTs(req, res) {
  const httpPlaybackUrl = getSetting('http_playback_url', getSetting('acexy_base_url', 'http://acexy:8080')).replace(/\/$/, '');
  const upstreamUrl = `${httpPlaybackUrl}/ace/getstream?id=${encodeURIComponent(req.params.id)}`;

  const controller = new AbortController();
  req.on('close', () => {
    controller.abort();
  });

  try {
    const upstream = await fetch(upstreamUrl, { signal: controller.signal });
    pipeUpstream(upstream, res);
  } catch (err) {
    if (!res.headersSent) res.status(502).send('Errore proxy TS: ' + err.message);
  }
}

// ---------- Proxy HLS nativo dell'engine (sorgente primaria del player web) ----------

// Il transport HLS è quello che l'engine offre nativamente per il playback
// web: invece di spingere MPEG-TS grezzo dentro mpegts.js (che lato browser
// deve demuxare e rimuxare in tempo reale, con stalli e ricaricamenti quando
// la rete o il decoder vacillano), l'engine segmenta lui stesso il flusso e
// il player (hls.js) gestisce buffering/retry con una macchina a stati
// pensata esattamente per il live.
//
// Perché l'upstream DEVE essere l'engine e non acexy: acexy (0.2.2) espone
// solo /ace/getstream, nessun altro path /ace/* — una richiesta di manifest
// ad acexy sarebbe un 404 di sicuro (e la sua modalità M3U8 sperimentale è
// dichiarata "non tested, discouraged" dall'autore). L'engine invece risponde
// su /ace/manifest.m3u8?id=..., che è anche il motivo per cui lo stack
// pubblica la sua porta HTTP. Il multiplexing multi-client di acexy qui non
// serve: l'HLS non usa /ace/getstream (limitata a un client per canale),
// ma solo manifest e segmenti, che l'engine serve a più client senza problemi.
//
// Risoluzione dell'upstream: proviamo più candidate in ordine e ricordiamo
// per qualche minuto il primo che risponde con un manifest valido.
//   1. engine interno (http://acestream:<HTTP_PORT>) — sempre presente nello
//      stack Compose;
//   2. http_playback_url se impostato (engine di riproduzione configurato
//      dall'utente, es. un engine remoto);
//   3. acexy_base_url in coda: normalmente è acexy (che qui risponderà 404,
//      costo di una richiesta), ma chi ha puntato quel campo a un engine nudo
//      trova lì il suo manifest.
const HLS_BASE_TTL = 5 * 60 * 1000;    // quanto ricordiamo l'upstream che funziona
const HLS_NEG_TTL = 90 * 1000;         // quanto ricordiamo che un id è appena fallito
const HLS_MANIFEST_TIMEOUT = 15000;    // il primo manifest può attenderne il prebuffering, ma non all'infinito

const hlsBaseCache = { base: null, until: 0 };
const hlsNegativeCache = new Map(); // id -> istante di scadenza

function resolveHlsCandidateBases() {
  const candidates = [getEngineBaseUrl()];
  const playbackUrl = getSetting('http_playback_url', '').replace(/\/$/, '');
  if (playbackUrl) candidates.push(playbackUrl);
  const acexyUrl = getSetting('acexy_base_url', 'http://acexy:8080').replace(/\/$/, '');
  if (!candidates.includes(acexyUrl)) candidates.push(acexyUrl);
  return candidates;
}

function cachedHlsBase() {
  return Date.now() < hlsBaseCache.until ? hlsBaseCache.base : null;
}

// Upstream per i segmenti: normalmente è quello appreso dal manifest (cache).
// Se la cache è vuota (es. webui appena riavviata tra manifest e segmenti)
// usiamo il primo candidate senza probing: i segmenti arrivano a raffica e
// un probing per ognuno introdurrebbe solo ritardo.
function resolveHlsSegmentBase() {
  return cachedHlsBase() || resolveHlsCandidateBases()[0];
}

async function fetchHlsManifest(id, signal) {
  const now = Date.now();
  if ((hlsNegativeCache.get(id) || 0) > now) {
    return { ok: false, negative: true };
  }

  // Il base che funzionato l'ultima volta va provato per primo; se non
  // risponde più, gli altri candidate sono comunque in coda.
  const cached = cachedHlsBase();
  const bases = cached
    ? [cached, ...resolveHlsCandidateBases().filter((b) => b !== cached)]
    : resolveHlsCandidateBases();

  const { accessToken } = getEngineParams();
  const tokenQs = accessToken ? `&token=${encodeURIComponent(accessToken)}` : '';
  const errors = [];

  for (const base of bases) {
    const upstreamUrl = `${base}/ace/manifest.m3u8?id=${encodeURIComponent(id)}${tokenQs}`;
    const controller = new AbortController();
    const onClientClose = () => controller.abort();
    signal.addEventListener('abort', onClientClose, { once: true });
    const timeout = setTimeout(() => controller.abort(), HLS_MANIFEST_TIMEOUT);
    try {
      const upstream = await fetch(upstreamUrl, { signal: controller.signal });
      if (upstream.ok) {
        const contentType = upstream.headers.get('content-type') || '';
        const text = await upstream.text();
        // Sanity check: il body deve davvero essere un manifest (l'engine
        // in teoria risponde 200 solo con m3u8, ma versioni diverse hanno
        // risposto in modi diversi — un body strano va trattato come
        // fallimento del candidate, non del transport).
        if (text.trimStart().startsWith('#EXTM3U') || /mpegurl/i.test(contentType)) {
          hlsBaseCache.base = base;
          hlsBaseCache.until = Date.now() + HLS_BASE_TTL;
          hlsNegativeCache.delete(id);
          return { ok: true, base, text };
        }
        errors.push(`${base}: HTTP 200 ma body non-M3U8`);
      } else {
        errors.push(`${base}: HTTP ${upstream.status}`);
      }
    } catch (err) {
      if (signal.aborted) return { ok: false, aborted: true };
      errors.push(`${base}: ${err.message}`);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onClientClose);
    }
  }

  // Nessun candidate ha risposto: negativo in cache per un minuto e mezzo,
  // così i retry ravvicinati del player (che rifiuta HLS e riparte con TS)
  // non martellano l'engine di richieste destinate a fallire di nuovo.
  hlsNegativeCache.set(id, Date.now() + HLS_NEG_TTL);
  return { ok: false, errors };
}

// Riscrive il manifest perché OGNI riferimento ai segmenti passi dal nostro
// proxy same-origin (le fetch di hls.js sono soggette a CORS come quelle di
// mpegts.js). L'engine costruisce gli URL dei segmenti dall'header Host con
// cui l'abbiamo interrogato — quindi assoluti verso http://acestream:<port>,
// un host che il browser non può raggiungere — oppure li emette relativi.
// Tre forme da gestire:
//   1. assoluti http(s) con path interno (/ace/..., /hls/...) → stesso path
//      via proxy;
//   2. root-relative ("/ace/segment/...") → SENZA riscrittura il browser li
//      risolverebbe contro la radice della webui, mancando la rotta proxy;
//   3. relativi puri ("segment-123.ts") → già corretti: il browser li
//      risolve contro l'URL del nostro manifest e la rotta catch-all li
//      inoltra all'engine.
// La stessa riscrittura vale per gli attributi URI="..." delle righe di
// controllo (#EXT-X-MAP per l'init segment, #EXT-X-KEY per le chiavi).
function rewriteHlsManifest(text, id, proxyOrigin) {
  const proxyBase = `${proxyOrigin}/stream-proxy/hls/${id}`;
  function rewriteUrl(rawUrl) {
    const url = String(rawUrl).trim();
    if (/^https?:\/\//i.test(url)) {
      try {
        const parsed = new URL(url);
        if (parsed.pathname.startsWith('/ace/') || parsed.pathname.startsWith('/hls/')) {
          return proxyBase + parsed.pathname + parsed.search;
        }
        return url; // host estraneo (non dovrebbe capitare con l'engine): si lascia stare
      } catch {
        return url;
      }
    }
    if (url.startsWith('/')) return proxyBase + url;
    return url;
  }
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, u) => `URI="${rewriteUrl(u)}"`);
      }
      return rewriteUrl(line);
    })
    .join('\n');
}

async function proxyHlsManifest(req, res) {
  if (!/^[a-fA-F0-9]{40}$/.test(req.params.id)) return res.status(400).send('invalid id');

  // Abort quando il client (hls.js) chiude la richiesta: senza, un reload
  // del player lascerebbe fetch appese verso l'engine per il timeout pieno.
  const clientSignal = new AbortController();
  req.on('close', () => clientSignal.abort());

  try {
    const result = await fetchHlsManifest(req.params.id, clientSignal.signal);
    if (!result.ok) {
      if (result.aborted) return; // client andato via: niente da rispondere
      if (result.negative) {
        return res.status(404).send('HLS manifest recently failed for this stream');
      }
      console.error(`[stream-proxy] manifest HLS fallito per ${req.params.id}: ${(result.errors || []).join(' | ')}`);
      return res.status(502).send('Errore HLS: ' + (result.errors || []).join(' | '));
    }
    const proxyOrigin = `${req.protocol}://${req.get('host')}`;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(rewriteHlsManifest(result.text, req.params.id, proxyOrigin));
  } catch (err) {
    if (!res.headersSent) res.status(502).send('Errore proxy HLS: ' + err.message);
  }
}

// Catch-all per segmenti/sotto-risorse HLS: inoltra tutto ciò che arriva
// dopo /stream-proxy/hls/:id/ allo stesso path relativo sull'engine che ha
// prodotto il manifest (base in cache — vedi resolveHlsSegmentBase),
// preservando la query string originale.
async function proxyHlsPassthrough(req, res) {
  if (!/^[a-fA-F0-9]{40}$/.test(req.params.id)) return res.status(400).end();

  const relativePath = req.params[0] || '';
  const queryString = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const upstreamUrl = `${resolveHlsSegmentBase()}/${relativePath}${queryString}`;

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    const upstream = await fetch(upstreamUrl, { signal: controller.signal });
    if (!upstream.ok) {
      console.error(`[stream-proxy] passthrough HLS ${upstream.status} per ${upstreamUrl}`);
    }
    pipeUpstream(upstream, res);
  } catch (err) {
    if (!res.headersSent) res.status(502).send('Errore proxy HLS (' + upstreamUrl + '): ' + err.message);
  }
}

module.exports = { proxyTs, proxyHlsManifest, proxyHlsPassthrough };
