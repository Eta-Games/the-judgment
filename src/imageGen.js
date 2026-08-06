// Generazione dell'immagine per la foto-prova dell'imprevisto "La Foto".
//
// Usa Pollinations.ai (https://pollinations.ai): API di image-generation
// completamente gratuita e senza bisogno di API key. Basta costruire un URL
// GET con il prompt nel path: l'URL stesso è l'immagine, quindi il client
// (browser) può usarlo direttamente in un tag <img src="...">, senza che il
// server debba scaricare o salvare nulla.

const POLLINATIONS_BASE = 'https://image.pollinations.ai/prompt/';

// Prefisso di stile per dare a tutte le foto-prova un look coerente:
// scattate male, sgranate, in bianco e nero, tipo prova forense da tribunale.
const STYLE_PREFIX =
  'grainy black and white forensic evidence photo, courtroom evidence photograph, ' +
  'low quality flash photo, security camera still, ';

// Parole/temi che, se presenti nella descrizione scritta da Lia, sconsigliano
// di generare davvero un'immagine (rischio di violare policy dei generatori
// di immagini: violenza grafica/sangue, armi puntate/uso esplicito, nudità e
// contenuti sessuali, minori in contesti a rischio, droghe pesanti, atti di
// autolesionismo). In questi casi si preferisce "secretare" la prova invece
// di tentare comunque la generazione: è un filtro volutamente prudente e
// grezzo (parole chiave), non un'analisi semantica.
const UNSAFE_PATTERNS = [
  /\bsangu\w*/i, /\bcadaver\w*/i, /\bferit\w* a coltellat\w*/i, /\bsgozz\w*/i,
  /\btortur\w*/i, /\bmutilaz\w*/i, /\bdecapit\w*/i, /\bstupr\w*/i,
  /\bnud\w+ integral\w*/i, /\bsesso\b/i, /\bsessual\w*/i, /\bpornograf\w*/i,
  /\bminorenne\w*/i, /\bbambin\w* nud\w*/i, /\bpedof\w*/i,
  /\barma da fuoco puntat\w*/i, /\bpistola puntata\w*/i, /\bsparator\w*/i,
  /\bsuicid\w*/i, /\bautolesion\w*/i, /\bimpicc\w*/i,
  /\bdroga pesant\w*/i, /\beroina\b/i, /\bsiringa piena\w*/i,
];

function isUnsafeDescription(description) {
  const testo = String(description || '');
  return UNSAFE_PATTERNS.some((pattern) => pattern.test(testo));
}

/**
 * Costruisce l'URL dell'immagine per la foto-prova a partire dalla
 * descrizione testuale (scritta da Lia). Non fa nessuna chiamata di rete:
 * l'URL generato è di per sé un'immagine valida (Pollinations la genera al
 * volo quando l'URL viene richiesto, es. dal browser del giocatore).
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
    safe: 'true', // filtro NSFW lato Pollinations, come ulteriore livello di sicurezza
  });
  const usedSeed = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 1_000_000);
  params.set('seed', String(usedSeed));

  return `${POLLINATIONS_BASE}${encodedPrompt}?${params.toString()}`;
}

/**
 * Punto d'ingresso principale: data la descrizione scritta da Lia, decide se
 * è sicuro generare davvero un'immagine oppure se è meglio "secretare" la
 * prova. Ritorna sempre { imageUrl, censored }: se censored è true, imageUrl
 * è null e il frontend mostra un placeholder invece della foto.
 *
 * @param {string} description
 * @param {number} [seed]
 * @returns {{ imageUrl: string|null, censored: boolean }}
 */
function generateEvidencePhoto(description, seed) {
  if (isUnsafeDescription(description)) {
    return { imageUrl: null, censored: true };
  }
  return { imageUrl: buildEvidencePhotoUrl(description, seed), censored: false };
}

module.exports = { buildEvidencePhotoUrl, generateEvidencePhoto, isUnsafeDescription };
