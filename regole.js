// Anteprima in pagina delle stesse regole della Edge Function (_shared/logica.ts): calcolaOrdine e
// calcolaProduzione per una riga sola. Il test magazzino/regole_test.ts le confronta con l'originale.

/**
 * Casse da ordinare per un prodotto contato: 0 se rimaste >= soglia o non contato.
 * @param {{ soglia: number, pieno: number }} p in mezze casse
 * @param {number | null} rimaste in mezze casse, null = non contato
 */
export function casseDaOrdinare(p, rimaste) {
  if (rimaste === null || rimaste >= p.soglia) return 0;
  return Math.max(0, Math.floor((p.pieno - rimaste) / 2));
}

/**
 * Pezzi da produrre per un preparato contato: 0 se rimasti >= soglia o non contato.
 * @param {{ soglia: number, pieno: number }} p in pezzi
 * @param {number | null} rimasti
 */
export function pezziDaProdurre(p, rimasti) {
  if (rimasti === null || rimasti >= p.soglia) return 0;
  return Math.max(0, p.pieno - rimasti);
}

/** Mezze casse -> testo: 3 -> "1½", 4 -> "2", 1 -> "½", 0 -> "0" (come mostraMezze). */
export function mezzeTesto(m) {
  const intere = Math.floor(m / 2);
  if (m % 2 === 0) return String(intere);
  return intere === 0 ? "½" : `${intere}½`;
}

/**
 * Giorno di consegna per un ordine fatto nella data indicata (come giornoConsegna):
 * il giorno dopo; sabato -> lunedì; domenica -> null.
 * @param {string} data AAAA-MM-GG
 */
export function giornoConsegna(data) {
  const [a, m, g] = data.split("-").map(Number);
  const d = new Date(Date.UTC(a, m - 1, g));
  const giorno = d.getUTCDay();
  if (giorno === 0) return null;
  d.setUTCDate(d.getUTCDate() + (giorno === 6 ? 2 : 1));
  return d.toISOString().slice(0, 10);
}
