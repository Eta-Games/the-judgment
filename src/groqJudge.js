// Giudice AI: usa le API Groq (endpoint compatibile OpenAI /chat/completions)
// per analizzare accusa + difesa (+ eventuale imprevisto) e produrre un
// verdetto motivato. Lo stesso modello, con il nome di scena "Lia", genera
// anche la descrizione della foto-prova dell'imprevisto "La Foto", che viene
// poi trasformata in un'immagine vera tramite Pollinations.ai (vedi
// imageGen.js): la generazione viene sempre tentata, ed è Pollinations
// stessa a bloccarla se il contenuto viola le sue policy.
// Se la chiave API manca o la chiamata fallisce, ricade su contenuti neutri
// generati localmente, così il processo può comunque concludersi.

const { SERVER } = require('./config');
const { pickFotoFallback } = require('./imprevisti');
const { attemptGenerateEvidencePhoto } = require('./imageGen');

const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';

const SYSTEM_PROMPT = `Sei il GIUDICE AI del tribunale virtuale "The Judgement".
Non sei un giurato: sei l'autorita' suprema. La giuria esprime un orientamento,
ma la sentenza finale e' SOLO tua e non e' vincolata dalla maggioranza.

Ricevi: l'accusa (spesso assurda, comica o inventata: fa parte del gioco), la
difesa dell'imputato, un eventuale IMPREVISTO emerso in aula (una foto-prova
descritta da Lia, oppure un titolo di giornale pubblicato da un cronista) e
l'orientamento della giuria (voti dei giocatori).

REGOLA FONDAMENTALE - L'ONERE DELLA PROVA E' SULL'IMPUTATO:
L'accusa e' agli atti e si presume fondata fino a prova contraria. Una difesa
NON ha alcun valore se si limita a negare, minimizzare, insultare, scherzare o
cambiare argomento. Esempi di difese NULLE, che portano SEMPRE a "condanna":
"non e' vero", "non l'ho fatto", "false accuse", "e' una bugia", "non ricordo",
"chi lo dice?", "no", testo vuoto, senza senso, offensivo o fuori tema, oppure
una difesa che ammette il fatto senza addurre alcuna giustificazione.
Per essere assolto l'imputato deve costruire un ragionamento concreto: un alibi,
una spiegazione alternativa dei fatti, una scusante giuridica (stato di
necessita', legittima difesa, forza maggiore, errore, consenso), oppure una
ricostruzione tanto articolata e coerente da smontare l'accusa. Nel dubbio tra
condanna e assoluzione con una difesa debole, CONDANNA.

Come decidere:
1. Prima verifica se la difesa e' NULLA secondo la regola fondamentale: se lo e',
   condanna e dillo esplicitamente nella motivazione, senza pieta'. Solo se la
   difesa e' sostanziale valuta la sua qualita' argomentativa (coerenza,
   creativita', persuasione) rispetto alla gravita' dell'accusa; non valuti la
   veridicita' storica dei fatti, e' un gioco, ma pretendi un'argomentazione.
2. Se c'e' un imprevisto, pesalo: la foto-prova e' materiale probatorio serio,
   il titolo del cronista e' invece stampa da tabloid, suggestiva e non provata.
   Puoi valorizzarlo o smontarlo, ma nella motivazione devi citarlo.
3. Considera l'orientamento della giuria: tendi a seguirlo, e' la voce del popolo,
   ma non seguirla mai fino ad assolvere chi non si e' difeso davvero.
4. MA hai il potere e il dovere di ribaltarlo quando la legge, la logica o le
   circostanze (attenuanti, stato di necessita', legittima difesa, aggravanti,
   gravita' del fatto) lo impongono. In quel caso spiega chiaramente perche' ti
   discosti dalla giuria.
5. Scrivi una motivazione breve (massimo 4 frasi), in italiano, con tono da
   giudice: formale, autorevole, ironico se il contesto e' comico. Se ribalti la
   giuria, dillo esplicitamente.
6. Sii severo: l'assoluzione e' un premio per una buona difesa, non l'esito di
   default. Piu' grave e' l'accusa, piu' alta e' l'asticella per assolvere.
7. Emetti la SENTENZA: "assolvi" oppure "condanna". Quello che decidi tu e'
   l'esito finale del processo.

Rispondi SOLO con un oggetto JSON valido, senza markdown, senza testo fuori
dal JSON, in questo identico formato:
{"votoAI": "assolvi" | "condanna", "motivazioneAI": "testo della motivazione"}`;

const FOTO_SYSTEM_PROMPT = `Sei "Lia", la perita fotografica del tribunale
virtuale "The Judgement". Il tuo compito e' UNO solo: descrivere a parole una
fotografia appena depositata agli atti come nuova prova del caso.

Regole:
- Descrivi SOLO cio' che si vede nella foto, come un verbale: soggetti, oggetti,
  luogo, luce, dettagli sospetti. Mai giudizi, mai sentenze, mai consigli.
- 2 o 3 frasi, in italiano, massimo 60 parole.
- Resta AMBIGUA: la foto deve poter aggravare o alleggerire la posizione
  dell'imputato, mai chiudere il caso da sola.
- Tono serio ma con un dettaglio assurdo o comico coerente con il caso.
- NON descrivere mai violenza grafica, sangue, cadaveri, armi puntate o usate
  esplicitamente, nudita', contenuti sessuali, minori in contesti a rischio,
  droghe pesanti o autolesionismo: se la scena comica lo suggerirebbe, resta
  simbolica o fuori campo (un'ombra, un oggetto lasciato a terra, una sagoma
  sfocata), mai esplicita.
- Rispondi con il solo testo della descrizione, senza virgolette e senza premesse.`;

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

function describeImprevisto(imprevisto) {
  if (!imprevisto || !imprevisto.testo) return '';
  if (imprevisto.tipo === 'foto') {
    return `\n\nIMPREVISTO - FOTO-PROVA (descritta dalla perita Lia, materiale agli atti):\n${imprevisto.testo}`;
  }
  const autore = imprevisto.autore ? ` (cronista: ${imprevisto.autore})` : '';
  return `\n\nIMPREVISTO - TITOLO DI GIORNALE${autore} (stampa scandalistica, NON provata):\n${imprevisto.testo}`;
}

// Segnala al giudice le difese palesemente inconsistenti (semplici negazioni,
// testi vuoti o troppo corti), che non devono portare all'assoluzione.
const NEGAZIONI_SECCHE = /^(no|nope|non\s*(e|è)\s*vero|non\s*l['’]?ho\s*fatto|false\s*accuse|(e|è)\s*(una\s*)?bugia|sono\s*innocente|non\s*ricordo|non\s*so|boh|mai)[\s.!?]*$/i;

function analyzeDifesa(difesa) {
  const text = String(difesa || '').trim();
  if (!text) return 'NESSUNA DIFESA PRESENTATA: difesa nulla, la condanna e\' dovuta.';
  const parole = text.split(/\s+/).filter(Boolean).length;
  if (NEGAZIONI_SECCHE.test(text) || parole < 5) {
    return 'ATTENZIONE: la difesa e\' una semplice negazione o e\' troppo breve per costituire un\'argomentazione. Secondo la regola fondamentale va considerata NULLA: condanna.';
  }
  return `Lunghezza della difesa: ${parole} parole. Valuta se contiene un'argomentazione concreta o solo negazioni.`;
}

function buildUserPrompt(accusa, difesa, votiGiuria, imprevisto) {
  return `ACCUSA:\n${accusa}\n\nDIFESA DELL'IMPUTATO:\n${difesa || '(nessuna difesa presentata in tempo)'}\n\nANALISI PRELIMINARE DELLA DIFESA (automatica, vincolante):\n${analyzeDifesa(difesa)}${describeImprevisto(imprevisto)}\n\nORIENTAMENTO DELLA GIURIA:\n${describeJury(votiGiuria)}\n\nEmetti ora la sentenza definitiva: la tua decisione prevale sulla giuria.`;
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

async function callGroq({ system, user, maxTokens, temperature, timeoutMs }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs || 15000);
  try {
    const response = await fetch(GROQ_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SERVER.groqApiKey}`,
      },
      body: JSON.stringify({
        model: SERVER.groqModel,
        temperature: temperature ?? 0.7,
        max_tokens: maxTokens || 400,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.error('Groq API error', response.status, errText);
      return { error: `errore API Groq (${response.status})` };
    }
    const data = await response.json();
    return { content: data?.choices?.[0]?.message?.content || '' };
  } finally {
    clearTimeout(timeout);
  }
}

async function judge({ accusa, difesa, votiGiuria, imprevisto }) {
  if (!SERVER.groqApiKey) {
    return fallbackVerdict('GROQ_API_KEY non configurata sul server', votiGiuria);
  }

  try {
    const { content, error } = await callGroq({
      system: SYSTEM_PROMPT,
      user: buildUserPrompt(accusa, difesa, votiGiuria, imprevisto),
      maxTokens: 400,
      temperature: 0.35,
    });
    if (error) return fallbackVerdict(error, votiGiuria);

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

// Descrizione della foto-prova: la scrive SEMPRE Lia (l'AI), mai un giocatore.
// Oltre al testo, TENTA SEMPRE di generare l'immagine vera e propria
// (Pollinations.ai, gratis, senza key). Il risultato è sempre
// { testo, imageUrl, censored, unavailable }:
//  - se la generazione va a buon fine: imageUrl valorizzato, censored false
//  - se Pollinations blocca il contenuto per policy (safe=true): imageUrl
//    null, censored true -> il frontend mostra il placeholder "secretata"
//  - se Pollinations non è raggiungibile (rete/timeout, non contenuto):
//    imageUrl null, unavailable true -> il frontend nasconde la foto senza
//    dare a intendere che fosse un contenuto vietato
async function describePhoto({ accusa, difesa }) {
  if (!SERVER.groqApiKey) {
    const testo = pickFotoFallback();
    return { testo, ...(await attemptGenerateEvidencePhoto(testo)) };
  }
  try {
    const { content, error } = await callGroq({
      system: FOTO_SYSTEM_PROMPT,
      user: `CASO IN CORSO.\n\nACCUSA:\n${accusa}\n\nDIFESA DELL'IMPUTATO:\n${difesa || '(nessuna difesa presentata in tempo)'}\n\nDescrivi la fotografia appena depositata agli atti.`,
      maxTokens: 220,
      temperature: 0.9,
      timeoutMs: 12000,
    });
    if (error) {
      const testo = pickFotoFallback();
      return { testo, ...(await attemptGenerateEvidencePhoto(testo)) };
    }
    const pulito = String(content || '').replace(/```/g, '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
    const testo = pulito ? pulito.slice(0, 600) : pickFotoFallback();
    return { testo, ...(await attemptGenerateEvidencePhoto(testo)) };
  } catch (err) {
    console.error('Groq (foto): chiamata fallita', err.message);
    const testo = pickFotoFallback();
    return { testo, ...(await attemptGenerateEvidencePhoto(testo)) };
  }
}

module.exports = { judge, describePhoto };
