// Immagine della foto-prova dell'imprevisto "La Foto".
//
// La descrizione della scena la scrive Lia (l'AI, vedi groqJudge.js); qui si
// decide COME diventa un'immagine, in base a IMAGE_PROVIDER nel .env:
//
//  - 'perchance' (default): l'API immagini di Perchance (https://perchance.org,
//    senza chiavi) è un'API *da browser*: si usa da una pagina web con un
//    iframe + postMessage. Non si può chiamare da Node. Quindi il server NON
//    genera nulla: sceglie UN client (il primo a rispondere a un ping, cioè
//    quello più veloce), gli manda il prompt e riceve da lui l'URL
//    dell'immagine, che poi gira a tutti. Così tutti vedono la stessa foto.
//    Vedi lobbyManager.js (assignFotoGenerator) e README.md, "Immagini".
//
//  - 'pollinations': vecchio metodo. Il server costruisce un URL
//    image.pollinations.ai e controlla che risponda con un'immagine.
//
//  - 'none': nessuna immagine, solo la descrizione scritta.
//
// Risultato sempre uniforme:
//   { provider, imageUrl, censored, unavailable, prompt?, negativePrompt?, seed? }

const crypto = require('crypto');
const { SERVER } = require('./config');

// Stile comune a tutte le foto-prova: scattate male, sgranate, tipo prova
// forense da tribunale. In inglese, perché i generatori lo capiscono meglio.
const STYLE_PREFIX =
  'grainy black and white forensic evidence photo, courtroom evidence photograph, ' +
  'low quality flash photo, security camera still, ';

const NEGATIVE_PROMPT =
  'text, caption, watermark, logo, signature, frame, border, colorful, deformed, extra limbs';

const POLLINATIONS_BASE = 'https://image.pollinations.ai/prompt/';

function buildEvidencePrompt(description) {
  const testo = String(description || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return `${STYLE_PREFIX}${testo}`;
}

function newSeed() {
  return crypto.randomInt(1_000_000_000);
}

// --- Pollinations (opzionale) ---------------------------------------------

function buildPollinationsUrl(prompt, seed) {
  const params = new URLSearchParams({
    width: '640',
    height: '640',
    nologo: 'true',
    safe: SERVER.pollinationsSafe ? 'true' : 'false',
    seed: String(seed),
  });
  return `${POLLINATIONS_BASE}${encodeURIComponent(prompt)}?${params.toString()}`;
}

// Prova DAVVERO a generare l'immagine (richiesta lato server) per sapere se è
// stata bloccata da Pollinations o se il servizio è solo irraggiungibile.
async function attemptPollinations(prompt, seed, timeoutMs = 10000) {
  const imageUrl = buildPollinationsUrl(prompt, seed);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(imageUrl, { signal: controller.signal });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.startsWith('image/')) {
      return { imageUrl, censored: false, unavailable: false };
    }
    return { imageUrl: null, censored: true, unavailable: false };
  } catch (err) {
    console.error('Pollinations non raggiungibile:', err.message);
    return { imageUrl: null, censored: false, unavailable: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Prepara l'immagine per la foto-prova a partire dalla descrizione della scena.
 * @param {string} description - scena (meglio se in inglese)
 */
async function prepareEvidenceImage(description) {
  const prompt = buildEvidencePrompt(description);
  const seed = newSeed();

  switch (SERVER.imageProvider) {
    case 'perchance':
      return {
        provider: 'perchance',
        prompt,
        negativePrompt: NEGATIVE_PROMPT,
        seed,
        imageUrl: null,
        censored: false,
        unavailable: false,
      };
    case 'pollinations':
      return { provider: 'pollinations', ...(await attemptPollinations(prompt, seed)) };
    default:
      return { provider: 'none', imageUrl: null, censored: false, unavailable: true };
  }
}

// Accetta solo URL https verso gli host consentiti (PERCHANCE_IMAGE_HOSTS).
// L'URL arriva da un client e viene rimandato a tutti: va controllato.
function validateImageUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 600) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  const ok = SERVER.imageHosts.some((h) => host === h || host.endsWith('.' + h));
  if (!ok) console.warn(`[The Judgement] URL immagine rifiutato: host '${host}' non in PERCHANCE_IMAGE_HOSTS.`);
  return ok ? u.toString() : null;
}

module.exports = { validateImageUrl, prepareEvidenceImage, buildEvidencePrompt, STYLE_PREFIX, NEGATIVE_PROMPT };
