// Funzioni pure delle sezioni del titolare (quadro, schede prodotto e preparato), senza DOM.
// Le importano la pagina e i test Deno (magazzino/titolare_test.ts).
// Unità: il quadro dà casse decimali; /stato e le schede lavorano in mezze casse (soglia, pieno, buttate).

const uno = (x) => {
  const r = Math.round(x * 10) / 10;
  return r === 0 ? 0 : r;
};
const cent = (x) => Math.round(x * 100) / 100;

/** Un venduto si usa solo se è un numero non negativo: null (conta mancante) o negativo (dati da controllare) = n.d. */
export const vendutoValido = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Date lavorative (domeniche escluse) da `da` ad `a` comprese, AAAA-MM-GG. */
export function lavorativi(da, a) {
  const out = [];
  const [y, m, g] = da.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1, g));
  for (let i = 0; i < 400; i++) {
    const s = d.toISOString().slice(0, 10);
    if (s > a) break;
    if (d.getUTCDay() !== 0) out.push(s);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/**
 * Cifre del quadro per lo schermo.
 * @param {object} q risposta di /quadro (con `giornate`: stato della conta e casse buttate per giorno lavorativo)
 * @param {{ id: number, nome: string, costoCassa: number | null }[]} prodotti da /prodotti (costi)
 */
export function aggregaQuadro(q, prodotti) {
  const giornata = new Map((q.giornate ?? []).map((g) => [g.data, g]));
  const costo = new Map(prodotti.map((p) => [p.id, p.costoCassa ?? null]));
  let acquistato = 0, acquistatoEuro = 0, venduto = 0, buttato = 0, buttatoEuro = 0;
  const costoMancanteAcq = [], costoMancanteButt = [], vendutoNd = [];
  for (const p of q.prodotti) {
    acquistato += p.acquistato;
    buttato += p.buttato;
    const c = costo.has(p.id) ? costo.get(p.id) : null;
    if (p.acquistato > 0) {
      if (c === null) costoMancanteAcq.push(p.nome);
      else acquistatoEuro += p.acquistato * c;
    }
    if (p.buttato > 0) {
      if (p.euroButtati === null) costoMancanteButt.push(p.nome);
      else buttatoEuro += p.euroButtati;
    }
    if (vendutoValido(p.venduto)) venduto += p.venduto;
    else if (p.giorni.length > 0) vendutoNd.push(p.nome);
  }

  // giorni del grafico: le conte chiuse del periodo, in ordine
  const date = [...new Set(q.prodotti.flatMap((p) => p.giorni.map((g) => g.data)))].sort();
  const barre = date.map((data) => {
    let v = 0;
    const nd = [];
    for (const p of q.prodotti) {
      const g = p.giorni.find((x) => x.data === data);
      if (!g) continue;
      if (vendutoValido(g.venduto)) v += g.venduto;
      else nd.push(p.nome);
    }
    const b = giornata.get(data)?.buttato ?? null; // senza la voce del giorno: buttato sconosciuto
    return { data, venduto: uno(v), buttato: b, nd };
  });

  // conte fatte: giorni lavorativi del periodo fino a ieri, più oggi se già chiusa
  const chiusa = (d) => giornata.get(d)?.conta === "chiusa";
  const giorni = lavorativi(q.da, q.a).filter((d) => d < q.a || chiusa(d));
  const chiuse = giorni.filter(chiusa).length;

  const spreco = q.prodotti
    .filter((p) => p.buttato > 0)
    .map((p) => ({ id: p.id, nome: p.nome, euro: p.euroButtati, casse: p.buttato, percento: p.spreco }))
    .sort((a, b) => (b.euro ?? -1) - (a.euro ?? -1) || b.casse - a.casse || a.nome.localeCompare(b.nome, "it"));

  return {
    acquistato: uno(acquistato),
    acquistatoEuro: cent(acquistatoEuro),
    costoMancanteAcq,
    venduto: uno(venduto),
    vendutoNd,
    buttato: uno(buttato),
    buttatoPercento: acquistato > 0 ? uno((buttato / acquistato) * 100) : null,
    buttatoEuro: cent(buttatoEuro),
    costoMancanteButt,
    conte: { fatte: chiuse, totale: giorni.length },
    barre,
    spreco,
  };
}

/**
 * Prodotti dell'ingrediente abituale senza costo o peso: spiegano un costo per pezzo mancante.
 * @param {number} preparatoId
 * @param {{ preparatoId: number, prodottoId: number }[]} ricette
 * @param {{ id: number, nome: string, costoCassa: number | null, kgCassa: number | null }[]} prodotti
 */
export function costoMancantePer(preparatoId, ricette, prodotti) {
  const per = new Map(prodotti.map((p) => [p.id, p]));
  return ricette.filter((r) => r.preparatoId === preparatoId)
    .map((r) => per.get(r.prodottoId))
    .filter((p) => p && (p.costoCassa === null || p.kgCassa === null))
    .map((p) => p.nome)
    .sort((a, b) => a.localeCompare(b, "it"));
}

/**
 * Suggerimento di Jarvis -> prodotto e verso (per «Cambia» e per la chiave di «Ignora», che non dipende dal
 * conteggio di sere che cambia ogni giorno). Il nome più lungo che apre il testo vince («Mele» vs «Mele golden»).
 * @param {string} testo
 * @param {{ id: number, nome: string }[]} prodotti
 */
export function leggiSuggerimento(testo, prodotti) {
  const t = String(testo ?? "");
  const p = prodotti.filter((x) => t.startsWith(`${x.nome}:`)).sort((a, b) => b.nome.length - a.nome.length)[0] ?? null;
  const verso = /forse alto/.test(t) ? "alto" : /forse basso/.test(t) ? "basso" : "altro";
  const nome = p?.nome ?? t.split(":")[0];
  return { prodotto: p, verso, chiave: `${nome}|${verso}` };
}

export const IGNORA_MS = 7 * 24 * 3600 * 1000;

/** Suggerimenti ancora da mostrare: quelli ignorati restano nascosti per 7 giorni. */
export function visibili(suggerimenti, prodotti, ignorati, adesso) {
  return suggerimenti.filter((s) => {
    const fino = ignorati[leggiSuggerimento(s, prodotti).chiave];
    return !(typeof fino === "number" && fino > adesso);
  });
}

/**
 * Numero scritto a mano (virgola o punto, «€» e spazi ammessi). "" -> null; testo non numerico -> NaN.
 * @param {string} testo
 */
export function leggiNumero(testo) {
  const t = String(testo ?? "").replace(/€/g, "").replace(/\s/g, "");
  if (t === "") return null;
  if (!/^\d+([.,]\d+)?$/.test(t)) return NaN;
  return Number(t.replace(",", "."));
}

/**
 * Controlli della scheda prodotto prima dell'invio. Soglia e pieno in mezze casse.
 * @returns {{ errori: string[], corpo: any }}
 */
export function validaProdotto(f) {
  const errori = [];
  const nome = String(f.nome ?? "").trim();
  const reparto = String(f.reparto ?? "").trim();
  if (nome === "") errori.push("Il nome è obbligatorio.");
  if (reparto === "") errori.push("Il reparto è obbligatorio.");
  if (!Number.isInteger(f.soglia) || f.soglia < 0) errori.push("Soglia non valida.");
  if (!Number.isInteger(f.pieno) || f.pieno < 0) errori.push("Livello pieno non valido.");
  else if (Number.isInteger(f.soglia) && f.pieno <= f.soglia) errori.push("Il livello pieno deve superare la soglia.");
  const costo = leggiNumero(f.costo);
  if (Number.isNaN(costo) || (costo !== null && costo < 0)) errori.push("Costo a cassa non valido (euro, es. 12,50).");
  const kg = leggiNumero(f.kg);
  if (Number.isNaN(kg) || (kg !== null && (kg <= 0 || Math.round(kg * 2) !== kg * 2))) {
    errori.push("Peso medio cassa non valido: kg maggiori di zero, a passi di 0,5.");
  }
  if (errori.length) return { errori, corpo: null };
  return {
    errori,
    corpo: {
      ...(f.id != null ? { id: f.id } : {}),
      nome,
      reparto,
      soglia: f.soglia,
      pieno: f.pieno,
      costoCassa: costo === null ? null : cent(costo),
      kgCassa: kg,
      attivo: !!f.attivo,
    },
  };
}

/**
 * Controlli della scheda preparato. Soglia e pieno in pezzi; ingredienti in kg (testo) -> grammi interi.
 * @returns {{ errori: string[], corpo: any }}
 */
export function validaPreparato(f) {
  const errori = [];
  const nome = String(f.nome ?? "").trim();
  if (nome === "") errori.push("Il nome è obbligatorio.");
  if (f.unita !== "busta" && f.unita !== "vaschetta") errori.push("Scegli busta o vaschetta.");
  if (!Number.isInteger(f.soglia) || f.soglia < 0) errori.push("Soglia non valida.");
  if (!Number.isInteger(f.pieno) || f.pieno < 0) errori.push("Livello pieno non valido.");
  else if (Number.isInteger(f.soglia) && f.pieno <= f.soglia) errori.push("Il livello pieno deve superare la soglia.");
  const ingredienti = [];
  const visti = new Set();
  for (const i of f.ingredienti ?? []) {
    const kg = leggiNumero(i.kg);
    if (kg === null || Number.isNaN(kg) || kg <= 0) {
      errori.push(`${i.nome}: kg non validi (maggiori di zero, es. 0,75).`);
      continue;
    }
    const grammi = Math.round(kg * 1000);
    if (grammi < 1) {
      errori.push(`${i.nome}: troppo poco.`);
      continue;
    }
    if (visti.has(i.prodottoId)) errori.push(`${i.nome}: ingrediente ripetuto.`);
    visti.add(i.prodottoId);
    ingredienti.push({ prodottoId: i.prodottoId, grammi });
  }
  if (errori.length) return { errori, corpo: null };
  return {
    errori,
    corpo: {
      ...(f.id != null ? { id: f.id } : {}),
      nome,
      unita: f.unita,
      soglia: f.soglia,
      pieno: f.pieno,
      attivo: !!f.attivo,
      ingredienti,
    },
  };
}

/** Euro per lo schermo: interi sopra i 100 €, due decimali sotto; separatori italiani. */
export function euro(x, decimali) {
  if (x === null || x === undefined || !Number.isFinite(x)) return "n.d.";
  const d = decimali ?? (Math.abs(x) >= 100 ? 0 : Number.isInteger(x) ? 0 : 2);
  // migliaia sempre col punto (it-IT non raggruppa le cifre da 4: «1380»)
  const [int, dec] = Math.abs(x).toFixed(d).split(".");
  const conPunti = int.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${x < 0 ? "−" : ""}${conPunti}${dec ? `,${dec}` : ""} €`;
}

/** Casse decimali per lo schermo: 7.5 -> "7½", 51.3 -> "51,3", 4 -> "4". */
export function casseTesto(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return "n.d.";
  const r = uno(x);
  const intere = Math.trunc(r);
  if (r - intere === 0.5) return intere === 0 ? "½" : `${intere}½`;
  return r.toLocaleString("it-IT", { maximumFractionDigits: 1 });
}
