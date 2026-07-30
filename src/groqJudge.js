// Giudice AI: usa le API Groq (endpoint compatibile OpenAI /chat/completions)
// per analizzare accusa + difesa e produrre un verdetto motivato.
// Se la chiave API manca o la chiamata fallisce, ricade su un verdetto
// neutro generato localmente, così il processo può comunque concludersi.

const { SERVER } = require('./config');

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

const SYSTEM_PROMPT = `Sei il GIUDICE AI del tribunale virtuale "The Judgement".
Non sei un giurato: sei l'autorita' suprema. La giuria esprime un orientamento,
ma la sentenza finale e' SOLO tua e non e' vincolata dalla maggioranza.

Ricevi: l'accusa (spesso assurda, comica o inventata: fa parte del gioco), la
difesa dell'imputato e l'orientamento della giuria (voti dei giocatori).

Come decidere:
1. Valuta la qualita' argomentativa della difesa rispetto all'accusa (coerenza,
   creativita', persuasione), NON la veridicita' dei fatti: e' un gioco.
2. Considera l'orientamento della giuria: tendi a seguirlo, e' la voce del popolo.
3. MA hai il potere e il dovere di ribaltarlo quando la legge, la logica o le
   circostanze (attenuanti, stato di necessita', legittima difesa, aggravanti,
   gravita' del fatto) lo impongono. In quel caso spiega chiaramente perche' ti
   discosti dalla giuria.
4. Scrivi una motivazione breve (massimo 4 frasi), in italiano, con tono da
   giudice: formale, autorevole, ironico se il contesto e' comico. Se ribalti la
   giuria, dillo esplicitamente.
5. Emetti la SENTENZA: "assolvi" oppure "condanna". Quello che decidi tu e'
   l'esito finale del processo.

Rispondi SOLO con un oggetto JSON valido, senza markdown, senza testo fuori
dal JSON, in questo identico formato:
{"votoAI": "assolvi" | "condanna", "motivazioneAI": "testo della motivazione"}`;

function describeJury(votiGiuria) {
  const voti = Array.isArray(votiGiuria) ? votiGiuria : [];
  if (voti.length === 0) return 'La giuria non si e\' espressa: decidi da solo.';
  const assolvi = voti.filter((v) => v.decisione === 'assolvi').length;
  const condanna = voti.filter((v) => v.decisione === 'condanna').length;
  const dettaglio = voti
    .map((v) => `- ${v.giocatore || 'giurato'}: ${v.decisione === 'assolvi' ? 'assolvi' : 'condanna'}`)
    .join('\n');
  const orientamento =
    assolvi > condanna
      ? `la giuria propende per l'ASSOLUZIONE (${assolvi} a ${condanna})`
      : condanna > assolvi
        ? `la giuria propende per la CONDANNA (${condanna} a ${assolvi})`
        : `la giuria e' in PARITA' (${assolvi} a ${condanna}): il tuo voto e' decisivo`;
  return `${orientamento}.\nVoti singoli:\n${dettaglio}`;
}

function buildUserPrompt(accusa, difesa, votiGiuria) {
  return `ACCUSA:\n${accusa}\n\nDIFESA DELL'IMPUTATO:\n${difesa || '(nessuna difesa presentata in tempo)'}\n\nORIENTAMENTO DELLA GIURIA:\n${describeJury(votiGiuria)}\n\nEmetti ora la sentenza definitiva: la tua decisione prevale sulla giuria.`;
}

function fallbackVerdict(reason, votiGiuria) {
  // Senza AI disponibile il giudice si allinea all'orientamento della giuria.
  const voti = Array.isArray(votiGiuria) ? votiGiuria : [];
  const assolvi = voti.filter((v) => v.decisione === 'assolvi').length;
  const condanna = voti.filter((v) => v.decisione === 'condanna').length;
  const favorevole = assolvi === condanna ? Math.random() > 0.5 : assolvi > condanna;
  return {
    votoAI: favorevole ? 'assolvi' : 'condanna',
    motivazioneAI:
      (favorevole
        ? 'In assenza di un\'analisi AI disponibile, il giudice si allinea alla giuria e concede il beneficio del dubbio.'
        : 'In assenza di un\'analisi AI disponibile, il giudice si allinea alla giuria e non ravvisa elementi sufficienti a discolpa.') +
      (reason ? ` (${reason})` : ''),
  };
}

function extractJson(text) {
  if (!text) return null;
  // Rimuove eventuali code fence ```json ... ``` che il modello a volte aggiunge
  const cleaned = text.replace(/```json|```/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function judge({ accusa, difesa, votiGiuria }) {
  if (!SERVER.groqApiKey) {
    return fallbackVerdict('GROQ_API_KEY non configurata sul server', votiGiuria);
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await fetch(GROQ_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SERVER.groqApiKey}`,
      },
      body: JSON.stringify({
        model: SERVER.groqModel,
        temperature: 0.7,
        max_tokens: 400,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(accusa, difesa, votiGiuria) },
        ],
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.error('Groq API error', response.status, errText);
      return fallbackVerdict(`errore API Groq (${response.status})`, votiGiuria);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    const parsed = extractJson(content);

    if (!parsed || (parsed.votoAI !== 'assolvi' && parsed.votoAI !== 'condanna')) {
      console.error('Groq: risposta non valida', content);
      return fallbackVerdict('risposta AI non interpretabile', votiGiuria);
    }

    return {
      votoAI: parsed.votoAI,
      motivazioneAI:
        typeof parsed.motivazioneAI === 'string' && parsed.motivazioneAI.trim()
          ? parsed.motivazioneAI.trim().slice(0, 1000)
          : 'Il giudice AI non ha fornito una motivazione dettagliata.',
    };
  } catch (err) {
    console.error('Groq: chiamata fallita', err.message);
    return fallbackVerdict('impossibile contattare le API Groq', votiGiuria);
  }
}

module.exports = { judge };
