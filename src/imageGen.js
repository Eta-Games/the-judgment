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
  });
  const usedSeed = Number.isFinite(seed) ? seed : Math.floor(Math.random() * 1_000_000);
  params.set('seed', String(usedSeed));

  return `${POLLINATIONS_BASE}${encodedPrompt}?${params.toString()}`;
}

module.exports = { buildEvidencePhotoUrl };
