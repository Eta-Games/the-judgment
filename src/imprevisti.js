// IMPREVISTI: colpi di scena che possono scattare DOPO la difesa dell'imputato
// e prima del voto della giuria. Ne esistono due tipi:
//
//  - 'foto'       -> la descrizione di una foto-prova, scritta SEMPRE da Lia
//                    (l'AI): nessun giocatore puo' inventarla o scegliere cosa
//                    mostra.
//  - 'giornalista'-> un giocatore casuale (mai l'imputato) diventa cronista e
//                    pubblica un titolo scandalistico. Non ha piena libertà:
//                    puo' solo riempire gli spazi vuoti di una frase scriptata.
//
// Ogni template è un array di segmenti di testo: tra un segmento e l'altro
// c'è uno spazio vuoto che il giocatore riempie.
// Es. ["È stato trovato un ", ". Questo conferma che è ", "."]
// ha 2 spazi vuoti: risultato = parti[0] + vuoto1 + parti[1] + vuoto2 + parti[2]

const GIORNALISTA_TEMPLATES = [
  { parts: ['È stato trovato un ', '. Questo conferma che è ', '.'] },
  { parts: ['Fonti vicine all\'imputato riferiscono che tutto è iniziato con ', '.'] },
  { parts: ['Testimoni oculari giurano di aver visto ', ' nei pressi del luogo del misfatto.'] },
  { parts: ['Secondo indiscrezioni, la vera causa sarebbe ', ', e non ', '.'] },
  { parts: ['Un video amatoriale mostrerebbe l\'imputato mentre ', '.'] },
  { parts: ['Gli inquirenti non escludono un collegamento con ', '.'] },
  { parts: ['"Non ho visto niente, ma ho sentito ', '" racconta un vicino sotto anonimato.'] },
  { parts: ['L\'imputato sarebbe stato avvistato poco prima con in mano ', '.'] },
  { parts: ['Una fonte anonima interna al tribunale sussurra che il vero movente sia ', '.'] },
  { parts: ['Il caso ricorda in modo inquietante un precedente episodio legato a ', '.'] },
  { parts: ['ESCLUSIVO: nel cassonetto dietro il tribunale è comparso ', ', e nessuno sa spiegare ', '.'] },
  { parts: ['Il quartiere è sotto shock: da giorni si parlava di ', ', ma nessuno immaginava ', '.'] },
  { parts: ['Un\'agenda sequestrata riporta una sola frase: "', '".'] },
  { parts: ['Le telecamere del vicino registrano un dettaglio inquietante: ', '.'] },
  { parts: ['Secondo un perito, la scena è compatibile con ', '.'] },
];

// Scene di riserva per l'imprevisto "foto", usate solo se Lia (l'AI) non è
// raggiungibile: restano volutamente ambigue, così il giudice deve
// interpretarle. `it` è il testo mostrato ai giocatori, `en` la stessa scena
// in inglese per il generatore di immagini.
const FOTO_FALLBACK = [
  {
    it: 'Nella foto si intravede l\'imputato di spalle, illuminato da un lampione, con qualcosa di scuro tra le mani: l\'immagine è mossa e non permette di capire di cosa si tratti.',
    en: 'a man seen from behind under a street lamp at night, holding something dark in his hands, motion blur',
  },
  {
    it: 'La foto mostra il luogo dei fatti dall\'alto: tutto è in ordine tranne una sedia rovesciata e un\'impronta che si allontana dalla scena.',
    en: 'overhead view of a tidy room, only an overturned chair and a single footprint leading away',
  },
  {
    it: 'Nell\'inquadratura appare un orologio da parete fermo su un\'ora sospetta, e sullo sfondo una porta socchiusa che nessuno ricorda di aver aperto.',
    en: 'a wall clock stopped at a suspicious hour, a half-open door in the dark background',
  },
  {
    it: 'Nella foto l\'imputato sorride verso l\'obiettivo mentre, dietro di lui, si svolge esattamente ciò di cui è accusato.',
    en: 'a man smiling at the camera while a chaotic scene unfolds behind him, flash photo',
  },
];

function pickGiornalistaTemplate() {
  const tpl = GIORNALISTA_TEMPLATES[Math.floor(Math.random() * GIORNALISTA_TEMPLATES.length)];
  return { parts: tpl.parts.slice(), blanks: tpl.parts.length - 1 };
}

// Compone il titolo del cronista alternando i segmenti scriptati agli spazi
// riempiti dal giocatore. Gli spazi mancanti diventano un puntinato "…".
function composeGiornalistaText(parts, blanks) {
  const filled = Array.isArray(blanks) ? blanks : [];
  let out = '';
  parts.forEach((part, i) => {
    out += part;
    if (i < parts.length - 1) {
      const raw = typeof filled[i] === 'string' ? filled[i].trim() : '';
      out += raw ? raw.slice(0, 120) : '…';
    }
  });
  return out.trim();
}

function pickFotoFallback() {
  const f = FOTO_FALLBACK[Math.floor(Math.random() * FOTO_FALLBACK.length)];
  return { it: f.it, en: f.en };
}

module.exports = {
  GIORNALISTA_TEMPLATES,
  FOTO_FALLBACK,
  pickGiornalistaTemplate,
  composeGiornalistaText,
  pickFotoFallback,
};
