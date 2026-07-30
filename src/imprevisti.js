// Template stile "titolo da tabloid" per l'imprevisto "Il Giornalista".
// Ogni template è un array di segmenti di testo: tra un segmento e l'altro
// c'è uno spazio vuoto che il giocatore riempie liberamente.
// Es. ["È stato trovato un ", ". Questo conferma che è ", "."]
// ha 2 spazi vuoti: risultato finale = parti[0] + vuoto1 + parti[1] + vuoto2 + parti[2]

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
];

module.exports = { GIORNALISTA_TEMPLATES };
