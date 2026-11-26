// Funzioni pure della pagina, senza DOM: le importano la pagina e i test Deno (magazzino/utili_test.ts).

/**
 * Codice di accesso da ciò che il dipendente incolla: il link intero (con #k=…) o il codice nudo.
 * @param {string} testo
 * @returns {string | null}
 */
export function estraiChiave(testo) {
  const t = String(testo ?? "").trim();
  if (t === "") return null;
  const m = t.match(/[#&?]k=([^&#\s]+)/);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
  if (/^https?:\/\//i.test(t) || /\s/.test(t)) return null; // link senza codice o frase
  return t;
}

/** Giorni da a a b (date AAAA-MM-GG). */
export function giorniTra(a, b) {
  const t = (d) => {
    const [x, y, z] = d.split("-").map(Number);
    return Date.UTC(x, y - 1, z);
  };
  return Math.round((t(b) - t(a)) / 86400000);
}

/** Data AAAA-MM-GG spostata di n giorni. */
export function spostaData(data, n) {
  const [a, m, g] = data.split("-").map(Number);
  const d = new Date(Date.UTC(a, m - 1, g + n));
  return d.toISOString().slice(0, 10);
}
