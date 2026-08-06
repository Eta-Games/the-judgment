// Generazione dell'immagine per la foto-prova dell'imprevisto "La Foto".
//
// Usa Pollinations.ai (https://pollinations.ai): API di image-generation
// completamente gratuita e senza bisogno di API key. Basta costruire un URL
// GET con il prompt nel path: l'URL stesso è l'immagine, quindi il client
// (browser) può usarlo direttamente in un tag <img src="...">.
//
// Filosofia sulla sicurezza: qui NON si tenta di indovinare a monte se una
// descrizione è "a rischio" (niente liste di parole vietate scritte da noi).
// Si prova SEMPRE a generare l'immagine; è Pollinations stessa, con il
// parametro safe=true, a decidere se il contenuto va bloccato — in quel caso
// risponde con un errore invece dell'immagine. Solo se succede questo
// mostriamo il placeholder "censurato" al giocatore.

const POLLINATIONS_BASE = 'https://image.pollinations.ai/prompt/';

// Prefisso di stile per dare a tutte le foto-prova un look coerente:
// scattate male, sgranate, in bianco e nero, tipo prova forense da tribunale.
const STYLE_PREFIX =
  'grainy black and white forensic evidence photo, courtroom evidence photograph, ' +
  'low quality flash photo, security camera still, ';

/**
 * Costruisce l'URL dell'immagine per la foto-prova a partire dalla
 * descrizione testuale (scritta da Lia). Non fa nessuna chiamata di rete:
 * l'URL è di per sé la richiesta di generazione (Pollinations genera al
 * volo quando l'URL viene effettivamente richiesto).
 *
 * @param {string} description - descrizione della foto (italiano va bene)
 * @param {number} [seed] - seed opzionale per rendere l'immagine riproducibile
 * @returns {string} URL dell'immagine
 */
function buildEvidencePhotoUrl(description, seed) {
  const testo = String(description || '').trim().slice(0, 400);
  const prompt = `${STYLE_PREFIX}${testo}`;
  const encodedPrompt = encodeURIComponent(prompt);

  const params = new URLSearchParams({
    width: '640',
    height: '640',
    nologo: 'true',
    safe: 'true', // lascia decidere a Pollinations se il contenuto va bloccato
  });
  const usedSeed = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 1_000_000);
  params.set('seed', String(usedSeed));

  return `${POLLINATIONS_BASE}${encodedPrompt}?${params.toString()}`;
}

/**
 * Prova DAVVERO a generare l'immagine (richiesta HTTP lato server, così
 * possiamo controllare l'esito prima di mandarla ai giocatori). Tre esiti
 * possibili:
 *  - successo: { imageUrl, censored: false, unavailable: false }
 *  - Pollinations ha bloccato il contenuto per policy (safe=true attivo):
 *    { imageUrl: null, censored: true, unavailable: false }
 *  - il servizio non è raggiungibile / troppo lento (problema di rete, non
 *    di contenuto): { imageUrl: null, censored: false, unavailable: true }
 *
 * @param {string} description
 * @param {number} [seed]
 * @param {number} [timeoutMs]
 */
async function attemptGenerateEvidencePhoto(description, seed, timeoutMs = 10000) {
  const imageUrl = buildEvidencePhotoUrl(description, seed);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(imageUrl, { signal: controller.signal });
    const contentType = res.headers.get('content-type') || '';
    if (res.ok && contentType.startsWith('image/')) {
      return { imageUrl, censored: false, unavailable: false };
    }
    // Pollinations ha risposto ma non con un'immagine: con safe=true attivo
    // è quasi sempre il segnale che il contenuto è stato bloccato per policy.
    return { imageUrl: null, censored: true, unavailable: false };
  } catch (err) {
    // Errore di rete/timeout: il servizio non è raggiungibile ora, non è un
    // blocco per contenuto. Non lo trattiamo come "censurato".
    console.error('Pollinations non raggiungibile:', err.message);
    return { imageUrl: null, censored: false, unavailable: true };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { buildEvidencePhotoUrl, attemptGenerateEvidencePhoto };
