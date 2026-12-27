const { LIMITS } = require('./config');
const { sanitizeText } = require('./utils');

const MIN_LEN = 15;
const MAX_BOZZE = 3;

function quasiUguale(bozza, testo) {
  return !!bozza && testo.startsWith(bozza) && testo.length - bozza.length <= 20;
}

function aggiornaFoto(trial, testo, avvia) {
  if (quasiUguale(trial.bozza, testo)) return;
  const gen = trial.fotoGen;
  if (gen && gen.image) {
    gen.done = true;
    clearTimeout(gen.timer);
    gen.resolve(null);
    trial.fotoGen = null;
  }
  trial.bozza = testo;
  trial.fotoPrefetch = avvia(testo);
}

function riceviBozza(lobby, socketId, payload, avvia) {
  const trial = lobby && lobby.trial;
  if (!trial || lobby.activePhase !== 'accusa' || trial.accusatoreId !== socketId) return;
  if (!trial.imprevistoPlan || trial.imprevistoPlan.tipo !== 'foto') return;
  const testo = sanitizeText(payload.text, LIMITS.accusaMaxLen);
  if (!testo || testo.length < MIN_LEN || (trial.bozze || 0) >= MAX_BOZZE) return;
  trial.bozze = (trial.bozze || 0) + 1;
  aggiornaFoto(trial, testo, avvia);
}

module.exports = { aggiornaFoto, riceviBozza };
