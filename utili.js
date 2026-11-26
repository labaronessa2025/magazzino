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

// ------------------------------------------------------------------ foto fattura

/** Casse = colli: in mezze (passo ½). null se i colli mancano o non sono un multiplo di ½ (si chiede a mano). */
export function mezzeDaColli(colli) {
  if (typeof colli !== "number" || !Number.isFinite(colli) || colli <= 0) return null;
  const m = colli * 2;
  return Math.abs(m - Math.round(m)) < 1e-9 ? Math.round(m) : null;
}

/** @param {Set<number>|number[]|undefined} saltate @param {number} i */
const saltataIn = (saltate, i) => (saltate instanceof Set ? saltate.has(i) : (saltate ?? []).includes(i));
const mezzeValide = (m) => Number.isInteger(m) && m >= 1;
/** Riga con un prodotto: esistente (prodottoId) o nuovo da creare (nome non vuoto). */
const abbinata = (r) => r.prodottoId != null || (typeof r.nuovo === "string" && r.nuovo.trim() !== "");

/**
 * Righe da chiedere una per volta («Quante casse di …?»): abbinate a un prodotto (anche nuovo), non saltate,
 * senza casse valide. Indici nell'ordine delle righe.
 * @param {{prodottoId: number|null, mezze: number|null, nuovo?: string|null}[]} righe
 * @param {Set<number>|number[]} [saltate]
 */
export function righeDaChiedere(righe, saltate = []) {
  const out = [];
  righe.forEach((r, i) => {
    if (!saltataIn(saltate, i) && abbinata(r) && !mezzeValide(r.mezze)) out.push(i);
  });
  return out;
}

/**
 * «CONFERMA TUTTO» si accende solo se ogni riga è saltata o abbinata (anche a un prodotto nuovo) con casse valide,
 * e almeno una resta.
 * @param {{prodottoId: number|null, mezze: number|null, nuovo?: string|null}[]} righe
 * @param {Set<number>|number[]} [saltate]
 */
export function prontaPerConferma(righe, saltate = []) {
  let attive = 0;
  for (const [i, r] of righe.entries()) {
    if (saltataIn(saltate, i)) continue;
    if (!abbinata(r) || !mezzeValide(r.mezze)) return false;
    attive++;
  }
  return attive > 0;
}

/** idOp stabile per riga: stessa foto, stessa riga, stesso arrivo (indice nella risposta originale di /fattura). */
export const idOpFattura = (impronta, indice) => `fattura|${impronta}|${indice}`;

const PAESI = new Set([
  "it", "be", "ec", "es", "fr", "nl", "de", "gr", "pt", "ma", "za", "cl", "nz", "cr", "co", "pe", "eg", "tr", "il", "us",
  "ar", "br", "at", "pl", "cn", "in", "tn", "dz", "do", "pa", "mx", "ue", "ce",
]);
const MINUSCOLE = new Set(["di", "da", "del", "della", "dei", "al", "e", "con"]);

/**
 * Nome proposto per un prodotto nuovo dal testo della fattura: senza paese, categoria (I°, II°…), calibro e numeri,
 * in maiuscole iniziali. «CASTAGNE MEDIE IT II°» -> «Castagne Medie».
 */
export function nomePulito(testo) {
  const parole = String(testo ?? "").replace(/[°º]/g, " ").replace(/[^\p{L}\p{N}/.,'\s-]/gu, " ").split(/\s+/)
    .filter((w) => w !== "");
  const out = [];
  for (let k = 0; k < parole.length; k++) {
    const w = parole[k].toLowerCase();
    if (w === "cal" || w === "cal." || w === "calibro") {
      if (k + 1 < parole.length && /\d/.test(parole[k + 1])) k++; // anche la misura che segue
      continue;
    }
    if (PAESI.has(w) || /^(i|ii|iii|iv|cat|cat\.|categoria|kg|gr|pz|nr)$/.test(w) || /\d/.test(w) || /^[/.,-]+$/.test(w)) {
      continue;
    }
    out.push(w);
  }
  return out.map((w, i) => (i > 0 && MINUSCOLE.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
}

const piano = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/**
 * Prodotti che contengono ogni parola cercata (senza accenti né maiuscole), in ordine alfabetico.
 * @template {{nome: string}} T
 * @param {T[]} prodotti
 * @param {string} q
 * @returns {T[]}
 */
export function cercaProdotti(prodotti, q) {
  const parole = piano(q).split(/\s+/).filter((w) => w !== "");
  return prodotti.filter((p) => parole.every((w) => piano(p.nome).includes(w)))
    .sort((a, b) => a.nome.localeCompare(b.nome, "it"));
}
