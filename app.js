// Web app del magazzino La Baronessa: conta della sera, arrivi, laboratorio; per il titolare anche quadro e gestione
// (prodotti, preparati, giornate, impostazioni). Le sezioni del titolare esistono solo se /stato dice «titolare»:
// le loro scritture vanno dritte al server (niente coda: un errore si mostra subito nella scheda).
// Ogni tocco aggiorna subito la pagina e va nella coda offline (coda.js); la coda si svuota a ogni ritorno
// della rete e ogni 10 s. Le regole di anteprima sono le stesse della funzione (regole.js, con test).
// Il ruolo «conta» non riceve né mostra mai costi o euro.
import { accoda, leggi, svuota } from "./coda.js";
import { casseDaOrdinare, giornoConsegna, mezzeTesto, pezziDaProdurre } from "./regole.js";
import {
  aggregaQuadro, casseTesto, costoMancantePer, euro, IGNORA_MS, lavorativi, leggiSuggerimento,
  validaPreparato, validaProdotto, visibili,
} from "./titolare.js";
import {
  cercaProdotti, estraiChiave, giorniTra, idOpFattura, mezzeDaColli, prontaPerConferma, righeDaChiedere,
  spostaData,
} from "./utili.js";

const API = "https://wbcszvjszruatmpigncd.supabase.co/functions/v1/magazzino";

// ------------------------------------------------------------------ indirizzo API e chiave

/** Solo indirizzi locali: un link costruito ad arte non può mandare la chiave altrove. */
function eLocale(u) {
  try {
    const x = new URL(u);
    return /^https?:$/.test(x.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
  } catch {
    return false;
  }
}

function scegliApi() {
  try {
    const q = new URLSearchParams(location.search).get("api");
    if (q !== null) {
      if (eLocale(q)) localStorage.setItem("mag-api", q.replace(/\/+$/, ""));
      else localStorage.removeItem("mag-api"); // ?api=produzione (o altro) torna all'indirizzo vero
    }
    const s = localStorage.getItem("mag-api");
    if (s && eLocale(s)) return s;
  } catch { /* localStorage non disponibile */ }
  return API;
}
const BASE = scegliApi();

const STATO_GIORNO = [
  "mag-stato", "mag-arrivi", "mag-chiusura", "mag-arrivi-mod", "mag-arrivi-idop", "mag-lab-bozza", "mag-lav",
  "mag-ignora", "mag-sez", "mag-fattura", "mag-fatture-oggi",
];

function leggiChiave() {
  const m = location.hash.match(/[#&]k=([^&]+)/);
  if (m) {
    try {
      if (localStorage.getItem("mag-k") !== decodeURIComponent(m[1])) {
        // chiave diversa (ruolo o telefono passato ad altri): niente stato del giorno della chiave vecchia
        for (const k of STATO_GIORNO) localStorage.removeItem(k);
      }
      localStorage.setItem("mag-k", decodeURIComponent(m[1]));
    } catch { /* senza localStorage la chiave vale solo per questa visita */ }
    history.replaceState(null, "", location.pathname + location.search);
    return decodeURIComponent(m[1]);
  }
  try {
    return localStorage.getItem("mag-k");
  } catch {
    return null;
  }
}
const CHIAVE = leggiChiave();

// ------------------------------------------------------------------ memoria locale

function carica(k, def) {
  try {
    const v = JSON.parse(localStorage.getItem(k) ?? "null");
    return v ?? def;
  } catch {
    return def;
  }
}
function salva(k, v) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch { /* pieno o vietato: la pagina va avanti */ }
}

const S = {
  stato: carica("mag-stato", null), // ultima risposta di /stato, con i tocchi applicati
  arrivi: carica("mag-arrivi", null), // ultima risposta di /arrivi
  lavOggi: carica("mag-lav", { data: null, voci: [] }),
  lab: carica("mag-lab-bozza", { sel: null, ingr: [], pezzi: 0 }),
  arriviMod: carica("mag-arrivi-mod", {}), // correzioni alla proposta prima di confermare
  fuori: { prodottoId: null, mezze: 2 },
  tab: carica("mag-tab", "conta"),
  aperte: new Set(), // cassetti «buttate» aperti
  accesi: new Set(), // valori da far lampeggiare al prossimo disegno
  cifrePrec: {},
  anelloPrec: null,
  chiusura: null, // risposta di /chiudi (copia in «mag-chiusura» per la ricarica)
  scartate: carica("mag-scartate", []), // operazioni respinte dal server: restano finché qualcuno avvisa Raffaele
  idArrivi: carica("mag-arrivi-idop", { data: null, ids: {} }), // un idOp stabile per riga della proposta
  // foto fattura: righe proposte con le scelte fatte (sopravvive a ricarica e rete persa). Mai importi qui:
  // il costo lo ricava il server dalla chiave opaca di ogni riga.
  fatt: carica("mag-fattura", null),
  attesaDal: null,
  sez: carica("mag-sez", "prodotti"), // sotto-sezione di GESTIONE (titolare)
  ignorati: carica("mag-ignora", {}), // suggerimenti di Jarvis nascosti: chiave -> scadenza (ms)
  // dati del titolare: solo in memoria, mai in localStorage (il telefono può passare a un dipendente)
  T: {
    periodo: 7,
    quadro: {}, // giorni -> risposta di /quadro
    prodotti: null, // /prodotti (con costi)
    preparati: null, // /preparati
    ricette: [],
    config: null,
    stati: {}, // data -> risposta di /stato di quel giorno
    arrivi: {}, // data -> elenco arrivi di quel giorno
    caricando: new Set(),
    errori: {}, // lettura -> messaggio (ogni sezione mostra solo il suo)
    anima: false, // le barre crescono solo al primo disegno dopo il caricamento
    form: null, // scheda aperta nella finestra
    edit: null, // { data, stato } giornata passata riaperta in correzione (risposta di /stato di quel giorno)
  },
  rete: null, // true dopo una risposta, false dopo un errore di rete
  negato: false,
  errore: null,
};

// ------------------------------------------------------------------ API

async function chiama(rotta, { metodo = "GET", corpo, query, tempo = 15000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), tempo);
  try {
    const qs = query ? `?${new URLSearchParams(query)}` : "";
    const headers = { "x-mag-key": CHIAVE ?? "" };
    if (corpo !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(`${BASE}/${rotta}${qs}`, {
      method: metodo,
      headers,
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: ctrl.signal,
      cache: "no-store",
    });
    let dati = null;
    try {
      dati = await r.json();
    } catch { /* corpo vuoto */ }
    S.rete = true;
    if (r.status === 401 || r.status === 403) S.negato = true;
    return { stato: r.status, ok: r.ok, dati };
  } catch (e) {
    S.rete = false;
    throw e;
  } finally {
    clearTimeout(t);
  }
}

// ------------------------------------------------------------------ utilità

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
/** Anagrafica intera per scegliere un prodotto (anche spenti, senza costi); prima del catalogo, gli attivi. */
const catalogo = () => S.stato?.catalogo ?? (S.stato?.prodotti ?? []).map((p) => ({ ...p, attivo: true }));
const nomeProdotto = (id) => catalogo().find((p) => p.id === id)?.nome ?? S.stato?.prodotti.find((p) => p.id === id)?.nome;
const GIORNI = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
const MESI = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre",
  "novembre", "dicembre"];
const maiusc = (s) => s.charAt(0).toUpperCase() + s.slice(1);
function giorno(data) {
  const [a, m, g] = data.split("-").map(Number);
  return { sett: GIORNI[new Date(Date.UTC(a, m - 1, g)).getUTCDay()], g, mese: MESI[m - 1], ddmm: `${g}/${m}` };
}
/** Numeri: in Rajdhani 700 (le cifre di Orbitron, 0 e 7 in testa, si leggono male). */
const num = (v) => esc(v);
const CESTINO =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/></svg>';
const casse = (n) => (n === 1 ? "1 cassa" : `${n} casse`);
const mezzeCasse = (m) => `${mezzeTesto(m)} ${m === 2 ? "cassa" : "casse"}`;
const kgTesto = (kg) => kg.toLocaleString("it-IT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const unitaPlur = (u, n) => (u === "vaschetta" ? (n === 1 ? "vaschetta" : "vaschette") : (n === 1 ? "busta" : "buste"));

/** Data di oggi a Roma (solo per l'avvio senza rete: di norma la data viene da /stato). */
function oggiRoma() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(Date.now())).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}`;
}

function avviso(testo, tipo = "") {
  const el = document.createElement("div");
  el.className = `avviso ${tipo}`;
  el.textContent = testo;
  el.addEventListener("click", () => el.remove());
  $("#avvisi").append(el);
  setTimeout(() => el.remove(), tipo === "errore" ? 9000 : 5000);
}

// ------------------------------------------------------------------ dati della conta

const chiaveRiga = (tipo, id) => `${S.stato.data}|${tipo}${id}`; // p = prodotto, r = preparato (id distinti)

function rigaDi(tipo, id) {
  const campo = tipo === "p" ? "prodottoId" : "preparatoId";
  return S.stato.righe.find((r) => r[campo] === id) ?? { rimaste: null, buttate: 0 };
}

function impostaRiga(tipo, id, v) {
  const campo = tipo === "p" ? "prodottoId" : "preparatoId";
  const i = S.stato.righe.findIndex((r) => r[campo] === id);
  const riga = {
    prodottoId: tipo === "p" ? id : null,
    preparatoId: tipo === "r" ? id : null,
    rimaste: v.rimaste,
    buttate: v.buttate,
  };
  if (i >= 0) S.stato.righe[i] = riga;
  else S.stato.righe.push(riga);
  salva("mag-stato", S.stato);
}

/** Le righe ancora in coda sono più nuove del server: si riapplicano sopra lo stato appena letto. */
function applicaCoda(stato) {
  for (const op of leggi()) {
    if (op.rotta !== "riga" || op.corpo.data !== stato.data) continue;
    const campo = op.corpo.prodottoId != null ? "prodottoId" : "preparatoId";
    const id = op.corpo[campo];
    const i = stato.righe.findIndex((r) => r[campo] === id);
    const riga = { prodottoId: op.corpo.prodottoId ?? null, preparatoId: op.corpo.preparatoId ?? null,
      rimaste: op.corpo.rimaste, buttate: op.corpo.buttate };
    if (i >= 0) stato.righe[i] = riga;
    else stato.righe.push(riga);
  }
  return stato;
}

const inCoda = (chiave) => leggi().some((o) => o.chiave === chiave);
const chiusa = () => S.stato?.conta?.stato === "chiusa";

function riepilogo() {
  const st = S.stato;
  let contati = 0, ordinare = 0, buttMezze = 0, buttPezzi = 0;
  const ordine = [], produzione = [], nonContati = [];
  for (const p of st.prodotti) {
    const r = rigaDi("p", p.id);
    if (r.rimaste !== null) contati++;
    else nonContati.push(p.nome);
    buttMezze += r.buttate;
    const c = casseDaOrdinare(p, r.rimaste);
    if (c > 0) {
      ordinare++;
      ordine.push({ nome: p.nome, casse: c });
    }
  }
  for (const p of st.preparati) {
    const r = rigaDi("r", p.id);
    if (r.rimaste !== null) contati++;
    else nonContati.push(p.nome);
    buttPezzi += r.buttate;
    const n = pezziDaProdurre(p, r.rimaste);
    if (n > 0) produzione.push({ nome: p.nome, pezzi: n, unita: p.unita });
  }
  const totale = st.prodotti.length + st.preparati.length;
  const sort = (a, b) => a.nome.localeCompare(b.nome, "it");
  return { contati, totale, ordinare, buttMezze, buttPezzi, ordine: ordine.sort(sort), produzione: produzione.sort(sort),
    nonContati };
}

// ------------------------------------------------------------------ caricamenti

async function caricaStato(tentativi = 3) {
  try {
    const prima = inviiRiusciti;
    const r = await chiama("stato");
    // una riga confermata durante la lettura non è più in coda da riapplicare: si rilegge
    if (r.ok && inviiRiusciti !== prima && tentativi > 1) return await caricaStato(tentativi - 1);
    if (!r.ok) {
      if (!S.negato) S.errore = r.dati?.errore ?? `Errore ${r.stato}`;
      return disegna();
    }
    S.errore = null;
    if (S.stato?.data !== r.dati.data) {
      S.chiusura = null;
      S.arriviMod = {};
      salva("mag-arrivi-mod", {});
    }
    r.dati._letto = oggiRoma(); // giorno del telefono alla lettura: se cambia, la data va riletta
    S.stato = applicaCoda(r.dati);
    controllaFattura();
    if (!chiusa()) {
      // riaperta (o mai chiusa): nessun esito di chiusura da mostrare
      if (S.chiusura && !S.chiusura.invio) S.chiusura = null;
      if (!S.chiusura) salva("mag-chiusura", null);
    } else if (!S.chiusura) {
      const c = carica("mag-chiusura", null);
      if (c?.data === S.stato.data && c.ruolo === S.stato.ruolo) S.chiusura = { ...c, invio: false };
    }
    // chiusa e già inviata altrove: l'esito vale anche qui
    if (S.chiusura && S.stato.conta?.inviata) S.chiusura = { ...S.chiusura, inviata: true, inCorso: false };
    salva("mag-stato", S.stato);
  } catch {
    /* senza rete si resta sull'ultimo stato salvato */
  }
  disegna();
}

async function caricaArrivi(tentativi = 3) {
  if (!S.stato) return;
  try {
    const prima = inviiRiusciti;
    const r = await chiama("arrivi", { query: { data: S.stato.data } });
    if (r.ok && inviiRiusciti !== prima && tentativi > 1) return await caricaArrivi(tentativi - 1);
    if (r.ok) {
      S.arrivi = r.dati;
      salva("mag-arrivi", S.arrivi);
    }
  } catch { /* si usa l'ultimo elenco */ }
  if (S.tab === "arrivi") disegna();
}

// ------------------------------------------------------------------ coda: invio

let ricaricaDopo = false;
let inviiRiusciti = 0; // se cambia mentre /stato è in viaggio, la risposta può essere più vecchia della coda

/** Rete assente e 5xx: l'operazione resta. Altri 4xx: si scarta con un avviso, altrimenti bloccherebbe la coda. */
async function inviaOp(op) {
  const r = await chiama(op.rotta, { metodo: "POST", corpo: op.corpo });
  if (r.ok) {
    inviiRiusciti++;
    if (r.dati?.avviso) avviso(r.dati.avviso, "attenzione");
    if (op.rotta === "arrivo") {
      arrivoConfermato(op, r.dati);
      ricaricaDopo = true;
    }
    return;
  }
  if (r.stato >= 500 || r.stato === 408 || r.stato === 429) throw new Error(`server ${r.stato}`);
  if (r.stato === 401 || r.stato === 403) throw new Error("accesso negato");
  scarta(op, r);
  ricaricaDopo = true;
}

/** L'arrivo confermato entra subito nell'elenco locale: nessun ridisegno mostra di nuovo «Conferma». */
function arrivoConfermato(op, dati) {
  const c = op.corpo;
  if (!S.arrivi || S.arrivi.data !== c.data) S.arrivi = { data: c.data, arrivi: [], proposta: [] };
  // stesso arrivo = stesso id del server o stesso idOp: mai due righe
  if (!S.arrivi.arrivi.some((a) => (dati?.id != null && a.id === dati.id) || (a.idOp != null && a.idOp === c.idOp))) {
    S.arrivi.arrivi.push({
      id: dati?.id ?? null,
      idOp: c.idOp ?? null,
      prodottoId: c.prodottoId,
      nome: nomeProdotto(c.prodottoId) ?? "",
      mezze: c.mezze,
      origine: c.origine,
    });
  }
  salva("mag-arrivi", S.arrivi);
}

/** Cosa conteneva un'operazione, in parole (per il riquadro dei dati non salvati). */
function contenuto(op) {
  const st = S.stato, c = op.corpo;
  const nomeP = (id) => nomeProdotto(id) ?? "prodotto";
  if (op.rotta === "riga") {
    if (c.prodottoId != null) {
      const r = c.rimaste === null ? "non contato" : `rimaste ${mezzeCasse(c.rimaste)}`;
      return `${nomeP(c.prodottoId)}: ${r}${c.buttate ? ` · buttate ${mezzeCasse(c.buttate)}` : ""}`;
    }
    const n = st?.preparati.find((p) => p.id === c.preparatoId)?.nome ?? "preparato";
    return `${n}: ${c.rimaste === null ? "non contato" : `rimasti ${c.rimaste}`}${c.buttate ? ` · buttati ${c.buttate}` : ""}`;
  }
  if (op.rotta === "arrivo") {
    return `Arrivo ${nomeP(c.prodottoId)}: ${mezzeCasse(c.mezze)}${c.origine === "fuori_ordine" ? " (fuori ordine)" : ""}`;
  }
  const n = st?.preparati.find((p) => p.id === c.preparatoId)?.nome ?? "preparato";
  return `Lavorazione ${n}: ${c.pezzi} pezzi`;
}

/** Un 4xx non si riprova (bloccherebbe la coda), ma non si perde in silenzio: resta in «mag-scartate». */
function scarta(op, r) {
  S.scartate.push({
    data: op.corpo.data,
    cosa: contenuto(op),
    errore: r.dati?.errore ?? `errore ${r.stato}`,
    quando: new Date().toISOString(),
    op: { rotta: op.rotta, corpo: op.corpo },
  });
  salva("mag-scartate", S.scartate);
}

function riquadroScartate() {
  const n = S.scartate.length;
  if (n === 0) return "";
  return `<div class="pannello rosso" role="alert"><h3>${n === 1 ? "1 dato non salvato" : `${n} dati non salvati`}: avvisa Raffaele</h3>
    ${S.scartate.map((x) => `<div class="linea"><span>${esc(x.cosa)}<br><small>${esc(giorno(x.data).ddmm)} · ${esc(x.errore)}</small></span></div>`).join("")}
    <button class="secondario rosso largo" type="button" data-azione="scartate-ok" style="margin-top:10px">HO AVVISATO RAFFAELE</button></div>`;
}

async function spingi() {
  await svuota(inviaOp);
  if (ricaricaDopo) {
    ricaricaDopo = false;
    await Promise.all([caricaStato(), caricaArrivi()]);
  } else {
    disegna();
  }
}

// ------------------------------------------------------------------ disegno

function rete() {
  const n = leggi().length;
  const el = $("#rete");
  const off = S.rete === false || !navigator.onLine;
  el.className = `rete${off ? " off" : n > 0 ? " coda" : ""}`;
  el.textContent = off ? (n > 0 ? `OFFLINE · ${n}` : "OFFLINE") : n > 0 ? `INVIO · ${n}` : "IN LINEA";
  el.title = n > 0 ? `${n} operazioni non ancora inviate` : "Tutto inviato";
}

const ICONE = {
  conta:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 9 9" stroke-width="3"/><circle cx="12" cy="12" r="3"/></svg>',
  arrivi:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="18" r="2"/><circle cx="17" cy="18" r="2"/></svg>',
  lab:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3"/><path d="M7 15h10"/></svg>',
  quadro:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  gestione:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/></svg>',
};

const titolare = () => S.stato?.ruolo === "titolare";

/** Schede per ruolo: QUADRO e GESTIONE solo se /stato risponde «titolare». */
function schede() {
  if (!titolare()) {
    return [
      { id: "conta", nome: "CONTA" },
      { id: "arrivi", nome: "ARRIVI" },
      { id: "lab", nome: "LABORATORIO" },
    ];
  }
  return [
    { id: "conta", nome: "CONTA" },
    { id: "arrivi", nome: "ARRIVI" },
    { id: "lab", nome: "LAB" },
    { id: "quadro", nome: "QUADRO" },
    { id: "gestione", nome: "GESTIONE" },
  ];
}

function disegnaSchede() {
  const coda = leggi();
  const pendenti = {
    conta: coda.some((o) => o.rotta === "riga" && o.corpo.data === S.stato.data), // le correzioni del passato no
    arrivi: coda.some((o) => o.rotta === "arrivo"),
    lab: coda.some((o) => o.rotta === "lavorazione"),
  };
  $("#schede").classList.toggle("cinque", schede().length > 3);
  $("#schede").innerHTML = schede().map((t) =>
    `<button class="scheda" role="tab" type="button" data-azione="scheda" data-id="${t.id}" aria-selected="${S.tab === t.id}">
      ${ICONE[t.id]}<span>${t.nome}</span>${pendenti[t.id] ? '<i class="punto" aria-label="non inviato"></i>' : ""}</button>`
  ).join("");
}

function disegna() {
  rete();
  const vista = $("#vista");
  const cta = $("#cta");
  if (!CHIAVE || S.negato) {
    $("#fondo").hidden = true;
    document.body.classList.add("senza-cta");
    $(".testata-dx").hidden = true;
    vista.innerHTML = `<div class="blocco-intero">
      <svg width="74" height="74" viewBox="0 0 74 74"><circle cx="37" cy="37" r="33" fill="none" stroke="#ff4d6a" stroke-width="2" stroke-dasharray="6 6"/><path d="M26 26l22 22M48 26L26 48" stroke="#ff4d6a" stroke-width="4" stroke-linecap="round"/></svg>
      <h2>LINK NON VALIDO</h2>
      <p>${installata()
        ? "Incolla il link che ti ha mandato Raffaele."
        : "Apri il link che ti ha mandato Raffaele, oppure incollalo qui sotto."}</p>
      <form class="incolla" id="form-chiave" novalidate>
        <label for="campo-chiave">Link o codice</label>
        <input id="campo-chiave" name="k" type="text" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Incolla qui il link">
        <button class="cta piccola" type="submit">APRI</button>
        <p class="errore-campo" id="errore-chiave" hidden>Questo non sembra il link della conta.</p>
      </form></div>`;
    return;
  }
  $("#fondo").hidden = false;
  if (!S.stato) {
    cta.hidden = true;
    document.body.classList.add("senza-cta");
    vista.innerHTML = S.rete === false || S.errore
      ? `<div class="blocco-intero"><h2>SERVE LA RETE</h2><p>${esc(S.errore ?? "Il primo avvio ha bisogno di internet. Riprova appena c'è campo.")}</p>
         <button class="secondario" type="button" data-azione="ricarica">RIPROVA</button></div>`
      : `<div class="caricamento"><div class="anello-car"></div><p>AVVIO DEL SISTEMA</p></div>`;
    return;
  }
  $("#ruolo").textContent = S.stato.ruolo === "titolare" ? "TITOLARE" : "CONTA";
  // scheda salvata di un altro ruolo (o del titolare su un telefono passato a un dipendente): si torna alla conta
  if (!schede().some((t) => t.id === S.tab)) {
    S.tab = "conta";
    salva("mag-tab", S.tab);
  }
  disegnaSchede();
  const corpo = S.tab === "arrivi"
    ? vistaArrivi()
    : S.tab === "lab"
    ? vistaLab()
    : S.tab === "quadro"
    ? vistaQuadro()
    : S.tab === "gestione"
    ? vistaGestione()
    : vistaConta();
  vista.innerHTML = riquadroScartate() + corpo;

  const mostraCta = S.tab === "conta" && !S.stato.domenica && !chiusa() && !S.chiusura;
  cta.hidden = !mostraCta;
  document.body.classList.toggle("senza-cta", !mostraCta);
  if (mostraCta) {
    const n = leggi().length;
    const off = S.rete === false || !navigator.onLine;
    cta.disabled = n > 0;
    cta.textContent = n === 0 ? "CHIUDI LA GIORNATA" : off ? `IN ATTESA DI RETE · ${n}` : `INVIO IN CORSO · ${n}`;
  }
  dopoDisegno();
}

function dopoDisegno() {
  for (const el of document.querySelectorAll("[data-flash]")) {
    if (S.accesi.has(el.dataset.flash)) el.classList.add("acceso");
  }
  S.accesi.clear();
  S.T.anima = false;
  const arco = document.querySelector(".reattore .arco");
  if (arco) {
    const fine = Number(arco.dataset.fine);
    const inizio = S.anelloPrec ?? Number(arco.dataset.vuoto);
    arco.style.strokeDashoffset = String(inizio);
    requestAnimationFrame(() => requestAnimationFrame(() => (arco.style.strokeDashoffset = String(fine))));
    S.anelloPrec = fine;
  }
}

// ------------------------------------------------------------------ vista Conta

function intestazione(titolo, sotto) {
  return `<h1 class="titolo">${esc(titolo)}</h1><p class="sotto">${esc(sotto)}</p>`;
}

function sottotitoloGiorno() {
  const g = giorno(S.stato.data);
  const c = giornoConsegna(S.stato.data);
  return `${maiusc(g.sett)} ${g.g} ${g.mese}${c ? ` · ordine per ${giorno(c).sett}` : ""}`;
}

function cifra(id, valore, etichetta, colore) {
  const prima = S.cifrePrec[id];
  if (prima !== undefined && prima !== valore) S.accesi.add(`cifra-${id}`);
  S.cifrePrec[id] = valore;
  return `<div class="cifra"><b data-flash="cifra-${id}" style="color:${colore}">${num(valore)}</b><i>${etichetta}</i></div>`;
}

function reattore(contati, totale) {
  const C = 2 * Math.PI * 70;
  const fine = totale === 0 ? C : C * (1 - contati / totale);
  const prima = S.cifrePrec.contati;
  if (prima !== undefined && prima !== contati) S.accesi.add("reattore");
  S.cifrePrec.contati = contati;
  return `<div class="reattore${contati === totale && totale > 0 ? " completo" : ""}" role="img" aria-label="${contati} contati su ${totale}">
    <svg viewBox="0 0 176 176">
      <defs><filter id="bagliore" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
      <linearGradient id="grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3ff0ff"/><stop offset="1" stop-color="${contati === totale ? "#94c11f" : "#7dffb0"}"/></linearGradient></defs>
      <circle cx="88" cy="88" r="84" fill="none" stroke="rgba(63,240,255,.15)" stroke-width="1"/>
      <g class="giro"><circle cx="88" cy="88" r="84" fill="none" stroke="#3ff0ff" stroke-width="2" stroke-dasharray="4 8" opacity=".6"/></g>
      <circle cx="88" cy="88" r="70" fill="none" stroke="rgba(63,240,255,.12)" stroke-width="11"/>
      <circle class="arco" cx="88" cy="88" r="70" fill="none" stroke="url(#grad)" stroke-width="11" stroke-linecap="round"
        stroke-dasharray="${C.toFixed(1)}" style="stroke-dashoffset:${fine.toFixed(1)}" data-vuoto="${C.toFixed(1)}" data-fine="${fine.toFixed(1)}"
        transform="rotate(-90 88 88)" filter="url(#bagliore)"/>
      <g class="giro2"><circle cx="88" cy="88" r="55" fill="none" stroke="rgba(148,193,31,.55)" stroke-width="1.5" stroke-dasharray="60 10 20 10"/></g>
      <circle cx="88" cy="88" r="47" fill="rgba(63,240,255,.06)"/>
    </svg>
    <div class="centro"><b data-flash="reattore">${num(contati)}<small>/${num(totale)}</small></b><span>CONTATI</span></div></div>`;
}

function voceConta(tipo, x) {
  const r = rigaDi(tipo, x.id);
  const chiave = chiaveRiga(tipo, x.id);
  const prod = tipo === "p";
  const ordina = prod ? casseDaOrdinare(x, r.rimaste) : pezziDaProdurre(x, r.rimaste);
  const sogliaT = prod ? mezzeTesto(x.soglia) : String(x.soglia);
  const vuoto = r.rimaste === null;
  const valoreT = vuoto ? "–" : prod ? mezzeTesto(r.rimaste) : String(r.rimaste);
  let sotto;
  if (vuoto) sotto = `<i>da contare · soglia ${sogliaT}</i>`;
  else if (ordina > 0) {
    sotto = prod
      ? `<i class="ordina">soglia ${sogliaT} · ordina ${casse(ordina)}</i>`
      : `<i class="ordina">soglia ${sogliaT} · produci ${ordina} ${unitaPlur(x.unita, ordina)}</i>`;
  } else sotto = `<i>soglia ${sogliaT} · ok</i>`;
  const classe = vuoto ? " da-contare" : ordina > 0 ? " sotto-soglia" : "";
  const aperto = S.aperte.has(chiave) || r.buttate > 0;
  const buttT = prod ? mezzeTesto(r.buttate) : String(r.buttate);
  const bloccato = chiusa();
  const id = `${tipo}${x.id}`;
  const nonInv = inCoda(chiave) ? '<span class="non-inviato">NON INVIATO</span>' : "";
  return `<div class="voce${classe}">${nonInv}
    <div class="riga">
      <button class="nome" type="button" data-azione="cassetto" data-chiave="${chiave}" aria-expanded="${aperto}" ${bloccato ? "disabled" : ""}>
        <b>${esc(x.nome)}</b>${sotto}
        <span class="tag-butt${r.buttate > 0 ? " piene" : ""}">${CESTINO}BUTTATE${r.buttate > 0 ? ` · ${buttT}` : ""}</span>
      </button>
      <div class="passo">
        <button class="tondo" type="button" data-azione="meno" data-t="${tipo}" data-id="${x.id}" aria-label="Meno ${esc(x.nome)}" ${bloccato ? "disabled" : ""}>−</button>
        <button class="valore${vuoto ? " vuoto" : r.rimaste === 0 ? " zero" : ""}" type="button" data-azione="zero" data-t="${tipo}" data-id="${x.id}" data-flash="${id}" aria-label="${vuoto ? "Non contato: tocca per segnare finito" : `Rimaste ${valoreT}`}" ${bloccato ? "disabled" : ""}>${num(valoreT)}</button>
        <button class="tondo" type="button" data-azione="piu" data-t="${tipo}" data-id="${x.id}" aria-label="Più ${esc(x.nome)}" ${bloccato ? "disabled" : ""}>+</button>
      </div>
    </div>
    ${aperto && !bloccato ? `<div class="buttate"><span>${prod ? "Casse buttate" : `${maiusc(unitaPlur(x.unita, 2))} buttate`}</span>
      <button class="tondo rosso" type="button" data-azione="butt-meno" data-t="${tipo}" data-id="${x.id}" aria-label="Meno buttate" ${r.buttate <= 0 ? "disabled" : ""}>−</button>
      <span class="valore" data-flash="b${id}" style="flex:none">${num(buttT)}</span>
      <button class="tondo rosso" type="button" data-azione="butt-piu" data-t="${tipo}" data-id="${x.id}" aria-label="Più buttate">+</button></div>` : ""}
  </div>`;
}

function vistaConta() {
  const st = S.stato;
  if (st.domenica) {
    return intestazione("Conta della sera", sottotitoloGiorno()) +
      `<div class="blocco-intero"><h2>LA DOMENICA NON SI CONTA</h2><p>Riposo meritato. La prossima conta è domani sera.</p></div>`;
  }
  if (chiusa() || S.chiusura) return vistaChiusa();
  const x = riepilogo();
  return intestazione("Conta della sera", sottotitoloGiorno()) +
    reattore(x.contati, x.totale) +
    `<div class="cifre">${cifra("ordinare", x.ordinare, "DA ORDINARE", "var(--or)")}${
      cifra("buttate", mezzeTesto(x.buttMezze), "BUTTATE", "var(--red)")
    }${cifra("mancano", x.totale - x.contati, "MANCANO", x.totale === x.contati ? "var(--lime)" : "var(--dim)")}</div>` +
    `<div class="elenco">${st.prodotti.map((p) => voceConta("p", p)).join("")}${
      st.preparati.length ? `<div class="blocco">PREPARATI</div>${st.preparati.map((p) => voceConta("r", p)).join("")}` : ""
    }</div>`;
}

const SVG_OK =
  '<svg width="38" height="38" viewBox="0 0 38 38"><circle cx="19" cy="19" r="16" fill="none" stroke="#94c11f" stroke-width="2" stroke-dasharray="74 26"/><path class="disegna" d="M11 19l6 6 10-11" fill="none" stroke="#94c11f" stroke-width="3" stroke-linecap="round"/></svg>';
const SVG_ATTESA =
  '<svg width="38" height="38" viewBox="0 0 38 38"><circle cx="19" cy="19" r="16" fill="none" stroke="rgba(63,240,255,.2)" stroke-width="3"/><path d="M19 3a16 16 0 0 1 16 16" fill="none" stroke="#3ff0ff" stroke-width="3" stroke-linecap="round"/></svg>';
const SVG_KO =
  '<svg width="38" height="38" viewBox="0 0 38 38"><circle cx="19" cy="19" r="16" fill="none" stroke="#ff4d6a" stroke-width="2"/><path d="M19 10v11M19 26v1" stroke="#ff4d6a" stroke-width="3.5" stroke-linecap="round"/></svg>';

function vistaChiusa() {
  const st = S.stato;
  const ch = S.chiusura;
  if (ch?.invio && !ch.ordine) {
    return intestazione("Chiusura in corso", sottotitoloGiorno()) +
      `<div class="esito attesa">${SVG_ATTESA}<div><b>GENERAZIONE LISTA</b><span>Calcolo dell'ordine e invio su Telegram…</span></div></div>`;
  }
  const ordine = ch?.ordine ?? (st.ordine ? { consegna: st.ordine.consegna, righe: st.ordine.righe } : null);
  const inviata = ch ? ch.inviata : !!st.conta?.inviata;
  const inCorso = !!ch?.inCorso && !inviata;
  const cons = ordine?.consegna ? giorno(ordine.consegna) : null;
  let esito;
  if (inviata) {
    esito = `<div class="esito ok">${SVG_OK}<div><b>INVIATA SU TELEGRAM</b><span>La lista è partita. Buona serata.</span></div></div>`;
  } else if (inCorso) {
    esito = `<div class="esito attesa">${SVG_ATTESA}<div><b>INVIO IN CORSO…</b><span>Controllo di nuovo tra pochi secondi.</span></div></div>`;
  } else {
    esito = `<div class="esito ko">${SVG_KO}<div style="flex:1"><b>NON INVIATA — RIPROVA</b><span>La giornata è chiusa, ma il messaggio non è partito.</span></div>
      <button class="secondario rosso largo" type="button" data-azione="riprova" ${ch?.invio ? "disabled" : ""}>${ch?.invio ? "INVIO…" : "RIPROVA L'INVIO"}</button></div>`;
  }
  const righe = ordine?.righe ?? [];
  return intestazione("Giornata chiusa", sottotitoloGiorno()) +
    esito +
    (ch?.avviso
      ? `<div class="pannello arancio"><h3>Attenzione</h3><p>${esc(ch.avviso)}</p></div>`
      : "") +
    `<div class="pannello"><h3>Ordine${cons ? ` per ${cons.sett} ${cons.ddmm}` : ""}</h3>${
      ch?.ordineMaiPartito
        ? '<p class="vuoto-testo">L\'ordine non è mai partito e la consegna è passata: verifica con il fornitore.</p>'
        : ch?.soloNumeri
        ? '<p class="vuoto-testo">Nessun ordine da inoltrare: la consegna è già passata.</p>'
        : righe.length
        ? righe.map((r) => `<div class="linea"><span>${esc(r.nome)}</span><b>${casse(r.casse)}</b></div>`).join("")
        : '<p class="vuoto-testo">Nessun prodotto sotto soglia.</p>'
    }</div>` +
    (ch?.ordine?.produzione?.length
      ? `<div class="pannello verde"><h3>Laboratorio domani</h3>${
        ch.ordine.produzione.map((p) => `<div class="linea"><span>${esc(p.nome)}</span><b>${p.pezzi} pz</b></div>`).join("")
      }</div>`
      : "") +
    (ch?.ordine?.nonContati?.length
      ? `<div class="pannello arancio"><h3>Non contati</h3><p>${esc(ch.ordine.nonContati.join(", "))}: fuori dalla lista.</p></div>`
      : "");
}

function apriRiepilogo() {
  const x = riepilogo();
  const g = giornoConsegna(S.stato.data);
  const f = $("#finestra");
  f.innerHTML = `<h2>CHIUDI LA GIORNATA</h2>
    <p class="sotto">Questa lista parte su Telegram${g ? ` per ${giorno(g).sett} ${giorno(g).ddmm}` : ""}.</p>
    ${x.nonContati.length
      ? `<div class="pannello arancio"><h3>${x.nonContati.length} non contati</h3><p>${esc(x.nonContati.join(", "))}.<br>Restano fuori dalla lista.</p></div>`
      : ""}
    <div class="pannello"><h3>Da ordinare</h3>${
      x.ordine.length
        ? x.ordine.map((r) => `<div class="linea"><span>${esc(r.nome)}</span><b>${casse(r.casse)}</b></div>`).join("")
        : '<p class="vuoto-testo">Nessun prodotto sotto soglia.</p>'
    }</div>
    ${x.produzione.length
      ? `<div class="pannello verde"><h3>Laboratorio</h3>${
        x.produzione.map((p) => `<div class="linea"><span>${esc(p.nome)}</span><b>${p.pezzi} ${unitaPlur(p.unita, p.pezzi)}</b></div>`).join("")
      }</div>`
      : ""}
    ${x.buttMezze || x.buttPezzi
      ? `<p class="sotto">Buttate: ${x.buttMezze ? mezzeCasse(x.buttMezze) : ""}${x.buttMezze && x.buttPezzi ? " · " : ""}${x.buttPezzi ? `${x.buttPezzi} preparati` : ""}</p>`
      : ""}
    <div class="fila"><button class="secondario" type="button" data-azione="annulla">TORNA</button>
    <button class="cta piccola" type="button" data-azione="conferma-chiudi">CONFERMA E INVIA</button></div>`;
  f.dataset.giorno = S.stato.data; // il riepilogo vale solo per il giorno in cui è stato aperto
  f.showModal();
}

function salvaChiusura() {
  const c = S.chiusura;
  salva("mag-chiusura", c?.ordine
    ? {
      data: S.stato.data,
      ruolo: S.stato.ruolo,
      ordine: c.ordine,
      avviso: c.avviso ?? null,
      inviata: !!c.inviata,
      inCorso: !!c.inCorso,
    }
    : null);
}

async function chiudiGiornata() {
  if (S.chiusura?.invio) return; // una sola /chiudi alla volta (Riprova, attesa e conferma)
  if (giornoCambiato()) return rinnovaGiorno(); // mai chiudere il giorno nuovo con un riepilogo di ieri
  const data = S.stato.data;
  S.chiusura = { ...(S.chiusura ?? {}), invio: true };
  disegna();
  try {
    await inviaChiusura(data);
  } finally {
    // anche dopo un'eccezione «Riprova» torna utilizzabile
    if (S.chiusura?.invio) {
      S.chiusura = S.chiusura.ordine ? { ...S.chiusura, invio: false } : null;
      disegna();
    }
  }
}

async function inviaChiusura(data) {
  let r;
  try {
    r = await chiama("chiudi", { metodo: "POST", corpo: { data } });
  } catch {
    r = null;
  }
  if (!r || r.stato >= 500) {
    // la risposta può essersi persa dopo la chiusura: si rilegge lo stato
    await caricaStato();
    if (chiusa()) {
      S.chiusura = { ...(S.chiusura?.ordine ? S.chiusura : {}), invio: false, inviata: !!S.stato.conta.inviata, inCorso: false };
      if (!S.chiusura.ordine) S.chiusura.ordine = S.stato.ordine ? { ...S.stato.ordine } : null;
    } else {
      S.chiusura = null;
      avviso("Nessuna risposta: la giornata non è chiusa. Riprova quando c'è rete.", "errore");
    }
    salvaChiusura();
    return disegna();
  }
  if (!r.ok) {
    S.chiusura = S.chiusura?.ordine ? { ...S.chiusura, invio: false, inCorso: false } : null;
    avviso(r.dati?.errore ?? `Errore ${r.stato}`, "errore");
    if (r.stato === 409 || r.stato === 422) await caricaStato();
    salvaChiusura();
    return disegna();
  }
  S.chiusura = { ...r.dati, invio: false };
  S.stato.conta = { ...(S.stato.conta ?? { corretta: false }), stato: "chiusa", inviata: r.dati.inviata };
  S.stato.ordine = { consegna: r.dati.ordine.consegna, testo: r.dati.testo, righe: r.dati.ordine.righe };
  salva("mag-stato", S.stato);
  if (r.dati.inviata) {
    S.attesaDal = null;
  } else if (r.dati.inCorso) {
    S.attesaDal ??= Date.now();
    // la presa dell'invio scade a 60 s: oltre i 70 s si smette di aspettare
    if (Date.now() - S.attesaDal > 70000) {
      S.chiusura.inCorso = false;
      S.attesaDal = null;
    } else setTimeout(() => chiudiGiornata(), 4000);
  } else {
    S.attesaDal = null;
  }
  salvaChiusura();
  disegna();
}

// ------------------------------------------------------------------ vista Arrivi

function arriviPendenti() {
  return leggi().filter((o) => o.rotta === "arrivo" && o.corpo.data === S.stato.data).map((o) => ({
    prodottoId: o.corpo.prodottoId,
    mezze: o.corpo.mezze,
    origine: o.corpo.origine,
    nome: nomeProdotto(o.corpo.prodottoId) ?? "",
    pendente: true,
  }));
}

function vistaArrivi() {
  if (fatturaInCorso()) return vistaFattura();
  if (S.fatt?.fase === "esito") {
    // solo l'esito: il «CONFERMA TUTTO» dell'ordine qui sotto rischierebbe di caricare la merce una seconda volta
    const g = giorno(S.stato.data);
    return intestazione("Arrivi di oggi", `${maiusc(g.sett)} ${g.g} ${g.mese} · fattura confermata`) + testaFattura();
  }
  const st = S.stato;
  const a = S.arrivi?.data === st.data ? S.arrivi : { arrivi: [], proposta: [] };
  const tutti = [...a.arrivi, ...arriviPendenti()];
  const g = giorno(st.data);
  const daFare = a.proposta.filter((p) => !tutti.some((x) => x.prodottoId === p.prodottoId && x.origine === "ordine"));
  const righe = a.proposta.map((p) => {
    const reg = tutti.filter((x) => x.prodottoId === p.prodottoId && x.origine === "ordine");
    if (reg.length) {
      const m = reg.reduce((s, x) => s + x.mezze, 0);
      const pend = reg.some((x) => x.pendente);
      return `<div class="voce registrata"><div class="riga"><div class="nome"><b>${esc(p.nome)}</b>
        <i>ordinate ${mezzeCasse(p.mezze)} · arrivate ${mezzeCasse(m)}</i></div>
        ${pend ? '<span class="non-inviato">NON INVIATO</span>' : `<span class="fatto">${SVG_OK.replace(/38/g, "26")}REGISTRATO</span>`}</div></div>`;
    }
    const m = S.arriviMod[p.prodottoId] ?? p.mezze;
    return `<div class="voce${m !== p.mezze ? " sotto-soglia" : ""}"><div class="riga">
      <div class="nome"><b>${esc(p.nome)}</b><i${m !== p.mezze ? ' class="ordina"' : ""}>ordinate ${mezzeCasse(p.mezze)}${m !== p.mezze ? " · corretto" : ""}</i></div>
      <div class="passo">
        <button class="tondo" type="button" data-azione="arr-meno" data-id="${p.prodottoId}" aria-label="Meno ${esc(p.nome)}" ${m <= 0 ? "disabled" : ""}>−</button>
        <span class="valore${m === 0 ? " zero" : ""}" data-flash="a${p.prodottoId}">${num(mezzeTesto(m))}</span>
        <button class="tondo" type="button" data-azione="arr-piu" data-id="${p.prodottoId}" aria-label="Più ${esc(p.nome)}">+</button>
      </div></div>
      <div class="extra"><button class="secondario verde largo" type="button" data-azione="arr-conferma" data-id="${p.prodottoId}" ${m <= 0 ? "disabled" : ""}>${m <= 0 ? "NON ARRIVATO" : `CONFERMA ${mezzeCasse(m).toUpperCase()}`}</button></div></div>`;
  }).join("");
  const altri = tutti.filter((x) => !(x.origine === "ordine" && a.proposta.some((p) => p.prodottoId === x.prodottoId)));
  // tutto il catalogo, spenti compresi (segnati): un arrivo si registra anche per un prodotto spento
  const elencoFuori = [...catalogo()].sort((x, y) => (y.attivo - x.attivo) || x.nome.localeCompare(y.nome, "it"));
  const scelto = S.fuori.prodottoId ?? elencoFuori[0]?.id;
  return intestazione("Arrivi di oggi", `${maiusc(g.sett)} ${g.g} ${g.mese} · merce dell'ordine di ieri`) +
    testaFattura() +
    `<div class="elenco" id="arrivi-a-mano">
      <div class="blocco">DALL'ORDINE</div>
      ${a.proposta.length ? righe : '<div class="pannello"><p class="vuoto-testo">Nessun ordine in consegna oggi. Gli arrivi si aggiungono qui sotto.</p></div>'}
      ${daFare.length > 1
        ? `<button class="cta piccola" type="button" data-azione="arr-tutto" style="margin:6px 0 4px">CONFERMA TUTTO</button>`
        : ""}
      <div class="blocco">FUORI ORDINE</div>
      <div class="voce"><div class="riga" style="flex-wrap:wrap">
        <select class="selettore" data-azione="fuori-prodotto" aria-label="Prodotto fuori ordine">
          ${elencoFuori.length
            ? elencoFuori.map((p) => `<option value="${p.id}"${p.id === scelto ? " selected" : ""}>${esc(p.nome)}${p.attivo ? "" : " · spento"}</option>`).join("")
            : '<option value="">Nessun prodotto in anagrafica</option>'}
        </select>
        <div class="nome"><i>Casse arrivate</i></div>
        <div class="passo">
          <button class="tondo" type="button" data-azione="fuori-meno" aria-label="Meno casse fuori ordine" ${S.fuori.mezze <= 1 ? "disabled" : ""}>−</button>
          <span class="valore" data-flash="fuori">${num(mezzeTesto(S.fuori.mezze))}</span>
          <button class="tondo" type="button" data-azione="fuori-piu" aria-label="Più casse fuori ordine">+</button>
        </div></div>
        <div class="extra"><button class="secondario largo" type="button" data-azione="fuori-aggiungi">AGGIUNGI FUORI ORDINE</button></div>
      </div>
      ${altri.length
        ? `<div class="pannello"><h3>Registrati oggi</h3>${
          altri.map((x) => `<div class="linea"><span>${esc(x.nome)} <small style="color:var(--dim)">${x.origine === "fuori_ordine" ? "fuori ordine" : "ordine"}</small></span>
            ${x.pendente ? '<span class="non-inviato">NON INVIATO</span>' : `<b>${mezzeCasse(x.mezze)}</b>`}</div>`).join("")
        }</div>`
        : ""}
    </div>`;
}

/** Un idOp per riga della proposta e per giorno: confermare di nuovo la stessa riga non crea un secondo arrivo. */
function idOpProposta(prodottoId) {
  if (S.idArrivi.data !== S.stato.data) S.idArrivi = { data: S.stato.data, ids: {} };
  S.idArrivi.ids[prodottoId] ??= crypto.randomUUID();
  salva("mag-arrivi-idop", S.idArrivi);
  return S.idArrivi.ids[prodottoId];
}

function registraArrivo(prodottoId, mezze, origine, idOp = crypto.randomUUID()) {
  accoda({ chiave: `arrivo|${idOp}`, rotta: "arrivo", corpo: { data: S.stato.data, prodottoId, mezze, origine, idOp } });
}

// ------------------------------------------------------------------ foto fattura (scheda Arrivi)
// Foto (fotocamera o galleria, fino a 4 pagine) -> /fattura legge e abbina -> revisione: prodotto, casse = colli,
// domanda una per volta per le righe senza colli -> CONFERMA TUTTO -> /fattura/conferma (dritta, non in coda).
// S.fatt (localStorage «mag-fattura»): righe e scelte, mai importi. F: solo in memoria (foto, importi del titolare).

const MAX_PAGINE = 4;
const LATO = 1600;
const MAX_B64 = 1_900_000; // il server accetta fino a 2 000 000 caratteri per foto

const F = {
  pagine: [], // { mime, base64, mini } ridotte sul telefono
  fase: null, // null | "pagine" | "lettura" | "errore"
  errore: null, // { testo, riprova }
  importi: [], // titolare: { importo, costoCassa } per indice di riga (solo in memoria)
  invio: false, // /fattura/conferma in viaggio
  domanda: null, // { i, mezze } finestra «Quante casse»
  scelta: null, // { i } finestra di scelta del prodotto
};

const salvaFatt = () => salva("mag-fattura", S.fatt);

/** La fattura salvata vale solo per il giorno e il ruolo in cui è stata letta. */
function controllaFattura() {
  if (!S.fatt || !S.stato) return;
  if (S.fatt.data !== S.stato.data || S.fatt.ruolo !== S.stato.ruolo || !Array.isArray(S.fatt.righe)) {
    S.fatt = null;
    F.importi = [];
    salvaFatt();
  } else if (S.fatt.fase === "invio" && !F.invio) {
    S.fatt.incerto = true; // ricaricata durante l'invio: esito ignoto, si riprova identico
  }
}

const fatturaInCorso = () => F.fase !== null || (S.fatt !== null && S.fatt.fase !== "esito");
const saltateDi = (righe) => righe.flatMap((r, i) => (r.saltata ? [i] : []));
const testoLetto = (r) => r.testi.join(" + ");
/** Nome da mostrare: il prodotto scelto, oppure il nome del prodotto nuovo. */
const nomeRiga = (r) => r.nome ?? r.nuovo ?? null;
const eNuova = (r) => r.prodottoId == null && typeof r.nuovo === "string";

/** Prodotti fra cui scegliere: tutto il catalogo di /stato (anche spenti, senza costi), per entrambi i ruoli. */
function prodottiScelta() {
  const out = new Map();
  for (const p of catalogo()) out.set(p.id, { id: p.id, nome: p.nome, attivo: p.attivo });
  // quelli già proposti dalla fattura (anche spenti) restano sempre sceglibili
  for (const r of S.fatt?.righe ?? []) {
    if (r.letto && !out.has(r.letto.prodottoId)) {
      out.set(r.letto.prodottoId, { id: r.letto.prodottoId, nome: r.letto.nome, attivo: !r.letto.spento });
    }
  }
  return [...out.values()];
}

/** Spento secondo l'anagrafica del titolare se c'è (si aggiorna dopo «accendi»), altrimenti secondo la lettura. */
function spentoDi(r) {
  if (r.prodottoId == null) return false;
  const p = (titolare() ? S.T.prodotti?.find((x) => x.id === r.prodottoId) : null) ??
    catalogo().find((x) => x.id === r.prodottoId);
  return p ? !p.attivo : !!r.spento;
}

// ---------------------------------------------------------------- foto: riduzione sul telefono

function caricaImmagine(file) {
  return new Promise((ok, ko) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => ok({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      ko(new Error("illeggibile"));
    };
    img.src = url;
  });
}

function suTela(img, lato) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const k = Math.min(1, lato / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff"; // PNG trasparenti: fondo bianco, non nero
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c;
}

/**
 * Foto ridotta a lato lungo 1600 px, JPEG 0.8 (più compressa se resta troppo grande). Le HEIC dell'iPhone le
 * converte Safari quando le disegna sulla tela; se il telefono non sa aprirla, l'errore lo dice chiaro.
 * @returns {Promise<{mime: string, base64: string, mini: string}>}
 */
async function riduciImmagine(file) {
  const { img, url } = await caricaImmagine(file);
  try {
    if (!img.naturalWidth || !img.naturalHeight) throw new Error("illeggibile");
    const c = suTela(img, LATO);
    let q = 0.8, dato = c.toDataURL("image/jpeg", q);
    while (dato.length - 23 > MAX_B64 && q > 0.45) {
      q -= 0.15;
      dato = c.toDataURL("image/jpeg", q);
    }
    if (!dato.startsWith("data:image/jpeg")) throw new Error("illeggibile");
    const t = suTela(img, 420);
    const mini = t.toDataURL("image/jpeg", 0.7);
    // tele liberate subito: Safari su iPhone ha un tetto di memoria per le tele
    for (const x of [c, t]) x.width = x.height = 0;
    return { mime: "image/jpeg", base64: dato.slice(dato.indexOf(",") + 1), mini };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function aggiungiFoto(files) {
  const lista = [...files];
  if (lista.length === 0) return;
  const posto = MAX_PAGINE - F.pagine.length;
  if (lista.length > posto) avviso(`Al massimo ${MAX_PAGINE} pagine: tengo le prime ${posto}.`, "attenzione");
  F.fase = "pagine";
  F.errore = null;
  F.riducendo = true;
  disegna();
  let rotte = 0;
  for (const file of lista.slice(0, posto)) {
    try {
      F.pagine.push(await riduciImmagine(file));
    } catch {
      rotte++;
    }
  }
  F.riducendo = false;
  if (rotte > 0) {
    avviso(
      rotte === 1
        ? "Questa foto non si apre sul telefono: rifalla con la fotocamera (o scegli un JPEG)."
        : `${rotte} foto non si aprono sul telefono: rifalle con la fotocamera.`,
      "errore",
    );
  }
  if (F.pagine.length === 0) F.fase = null;
  disegna();
}

$("#file-fattura").addEventListener("change", (e) => {
  const files = e.target.files ? [...e.target.files] : [];
  e.target.value = ""; // la stessa foto si può scegliere di nuovo
  aggiungiFoto(files);
});

/** Apertura del selettore: sincrona dal tocco (Safari la vieta fuori da un gesto). */
function apriSelettoreFoto() {
  if (F.pagine.length >= MAX_PAGINE) return avviso(`Al massimo ${MAX_PAGINE} pagine.`, "attenzione");
  $("#file-fattura").click();
}

// ---------------------------------------------------------------- lettura

// ---------------------------------------------------------------- fatture già caricate oggi (su questo telefono)

function fattureOggi() {
  const x = carica("mag-fatture-oggi", null);
  return x?.data === S.stato.data && Array.isArray(x.impronte) ? x.impronte : [];
}

function ricordaFattura(impronta) {
  const v = fattureOggi();
  if (!v.includes(impronta)) v.push(impronta);
  salva("mag-fatture-oggi", { data: S.stato.data, impronte: v });
}

/** Stessa impronta del server: SHA-256 di «mime:base64» unite da «|», prime 32 cifre esadecimali. */
async function improntaDi(pagine) {
  try {
    const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pagine.map((p) => `${p.mime}:${p.base64}`).join("|")));
    return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
  } catch {
    return null; // senza crypto.subtle il controllo lo fa la risposta del server
  }
}

/** Prima di leggere: stessa foto già caricata -> stop; un'altra fattura già caricata oggi -> si chiede. */
async function controllaELeggi() {
  if (F.fase === "lettura" || F.pagine.length === 0) return;
  const oggi = fattureOggi();
  if (oggi.length) {
    const imp = await improntaDi(F.pagine);
    if (imp && oggi.includes(imp)) {
      F.fase = "errore";
      F.errore = { testo: "Questa fattura è già stata caricata oggi.", stato: 409 };
      return disegna();
    }
    return apriFinestra(`<h2>UN'ALTRA FATTURA?</h2>
      <p class="conferma-testo">Hai già caricato una fattura oggi: è un'altra bolla? Se è la stessa, la merce verrebbe caricata due volte.</p>
      <div class="fila"><button class="secondario" type="button" data-azione="annulla">NO, È LA STESSA</button>
        <button class="cta piccola" type="button" data-azione="fatt-leggi-ok">SÌ, LEGGILA</button></div>`);
  }
  return leggiFatturaFoto();
}

async function leggiFatturaFoto() {
  if (F.fase === "lettura" || F.pagine.length === 0) return;
  F.fase = "lettura";
  F.errore = null;
  disegna();
  scrollTo({ top: 0 });
  let r;
  try {
    r = await chiama("fattura", {
      metodo: "POST",
      corpo: { immagini: F.pagine.map((p) => ({ mime: p.mime, base64: p.base64 })) },
      tempo: 150000, // fino a tre modelli da 45 s sul server
    });
  } catch {
    r = null;
  }
  if (!r || !r.ok) {
    const testo = !r
      ? "Nessuna risposta: controlla la rete e riprova. Le foto sono ancora qui."
      : r.dati?.errore ?? (r.stato === 413 ? "Foto troppo grandi: riprova con una pagina alla volta." : `Errore ${r.stato}.`);
    F.fase = "errore";
    F.errore = { testo, stato: r?.stato ?? 0 };
    return disegna();
  }
  const d = r.dati;
  if (fattureOggi().includes(d.impronta)) {
    F.fase = "errore";
    F.errore = { testo: "Questa fattura è già stata caricata oggi.", stato: 409 };
    return disegna();
  }
  S.fatt = {
    data: S.stato.data,
    ruolo: S.stato.ruolo,
    impronta: d.impronta,
    totaleColli: typeof d.totaleColli === "number" ? d.totaleColli : null,
    fase: "revisione",
    righe: d.proposte.map((p) => ({
      testi: Array.isArray(p.testi) ? p.testi : [],
      chiave: p.chiave ?? null,
      certezza: p.certezza,
      prodottoId: p.prodottoId,
      nome: p.nome,
      spento: !!p.spento,
      kg: typeof p.kg === "number" ? p.kg : null,
      colli: typeof p.colli === "number" ? p.colli : null,
      mezze: mezzeDaColli(p.colli),
      saltata: false,
      cambiata: false,
      // abbinamento proposto dal server, per tenerlo fra le scelte anche se spento
      letto: p.prodottoId == null ? null : { prodottoId: p.prodottoId, nome: p.nome, spento: !!p.spento },
      // nessun prodotto simile in anagrafica: si crea alla conferma con questo nome (modificabile dal titolare)
      motivo: p.motivo ?? null,
      nuovo: p.prodottoId == null && p.motivo === "nuovo" && p.nomeProposto ? p.nomeProposto : null,
      nomeProposto: p.nomeProposto ?? null,
    })),
    corpo: null, // corpo dell'ultima conferma tentata (si riprova identico)
    incerto: false,
    esito: null,
  };
  F.importi = titolare() ? d.proposte.map((p) => ({ importo: p.importo ?? null, costoCassa: p.costoCassa ?? null })) : [];
  F.fase = null;
  F.pagine = [];
  salvaFatt();
  if (titolare() && !S.T.prodotti) caricaAnagrafiche();
  disegna();
  scrollTo({ top: 0 });
  prossimaDomanda();
}

// ---------------------------------------------------------------- domande e scelte

function prossimaDomanda() {
  const f = S.fatt;
  if (!f || f.fase !== "revisione") return;
  const [i] = righeDaChiedere(f.righe, saltateDi(f.righe));
  if (i === undefined) {
    if ($("#finestra").open && F.domanda) $("#finestra").close();
    F.domanda = null;
    return;
  }
  chiediCasse(i);
}

function chiediCasse(i) {
  const f = S.fatt;
  const r = f.righe[i];
  const quante = righeDaChiedere(f.righe, saltateDi(f.righe));
  const pos = quante.indexOf(i);
  F.scelta = null;
  F.domanda = { i, mezze: Number.isInteger(r.mezze) && r.mezze >= 1 ? r.mezze : 2 };
  apriFinestra(`<div class="domanda">
    <p class="contatore-d">${quante.length > 1 && pos >= 0 ? `RIGA SENZA COLLI ${num(pos + 1)} DI ${num(quante.length)}` : "RIGA SENZA COLLI"}</p>
    <h2 tabindex="-1" autofocus>Quante casse di ${esc(nomeRiga(r))}?</h2>
    <p class="letto-d">${r.kg != null ? `fattura: <b>${num(kgTesto(r.kg).replace(/,00$/, ""))}</b> kg` : "fattura: kg non letti"}<br><small>${esc(testoLetto(r))}</small></p>
    <div class="passo gigante">
      <button class="tondo" type="button" data-azione="fatt-d-meno" aria-label="Mezza cassa in meno di ${esc(nomeRiga(r))}">−</button>
      <span class="valore" id="v-domanda" aria-live="polite">${num(mezzeTesto(F.domanda.mezze))}</span>
      <button class="tondo" type="button" data-azione="fatt-d-piu" aria-label="Mezza cassa in più di ${esc(nomeRiga(r))}">+</button>
    </div>
    <p class="unita-d" id="u-domanda">${F.domanda.mezze === 2 ? "cassa" : "casse"}</p>
    <div class="fila"><button class="secondario rosso" type="button" data-azione="fatt-d-salta">SALTA RIGA</button>
      <button class="cta piccola" type="button" data-azione="fatt-d-ok">CONFERMA</button></div></div>`);
}

function scegliProdotto(i) {
  const r = S.fatt.righe[i];
  const lista = prodottiScelta().sort((a, b) => a.nome.localeCompare(b.nome, "it"));
  // ricerca vuota: nessun suggerimento «simile» che spinga verso il prodotto sbagliato (e un alias sbagliato)
  const visibili = new Set(lista.map((p) => p.id));
  F.domanda = null;
  F.scelta = { i };
  apriFinestra(`<div class="scegli">
    <h2 tabindex="-1" autofocus>SCEGLI IL PRODOTTO</h2>
    <p class="letto-d"><small>Sulla fattura</small><br>${esc(testoLetto(r))}${r.kg != null ? ` · ${num(kgTesto(r.kg).replace(/,00$/, ""))} kg` : ""}</p>
    <input id="cerca-prodotto" class="cerca" type="search" value="" placeholder="Scrivi il nome del prodotto" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Cerca un prodotto">
    <div class="opzioni" id="opzioni">${lista.map((p) => `<button class="opzione${p.id === r.prodottoId ? " scelta-ora" : ""}" type="button" data-azione="fatt-sel" data-id="${p.id}"${visibili.has(p.id) ? "" : " hidden"} aria-label="Scegli ${esc(p.nome)}">
        <span>${esc(p.nome)}</span>${p.attivo ? "" : '<span class="etichetta">SPENTO</span>'}</button>`).join("")}</div>
    <p class="vuoto-testo" id="nessun-prodotto"${visibili.size ? " hidden" : ""}>Nessun prodotto con questo nome.</p>
    ${r.nomeProposto
      ? `<button class="secondario verde largo crea-p" type="button" data-azione="fatt-tieni-nuovo" data-n="${i}">${
        r.motivo === "nuovo" ? "NUOVO PRODOTTO" : "NON C'È: CREA"} «${esc(r.nomeProposto)}»</button>`
      : ""}
    <div class="fila"><button class="secondario" type="button" data-azione="annulla">ANNULLA</button>
      <button class="secondario rosso" type="button" data-azione="fatt-salta" data-n="${i}">SALTA RIGA</button></div></div>`);
}

function filtraScelta(q) {
  const bottoni = [...document.querySelectorAll("#opzioni .opzione")];
  const lista = bottoni.map((b) => ({ id: Number(b.dataset.id), nome: b.querySelector("span").textContent }));
  const ok = new Set(cercaProdotti(lista, q).map((p) => p.id));
  for (const b of bottoni) b.hidden = !ok.has(Number(b.dataset.id));
  $("#nessun-prodotto").hidden = ok.size > 0;
}

document.addEventListener("input", (e) => {
  if (e.target.id === "cerca-prodotto") filtraScelta(e.target.value);
  if (e.target.dataset?.nuovo !== undefined && S.fatt?.fase === "revisione" && titolare()) {
    // nome del prodotto nuovo: si salva a ogni tasto senza ridisegnare (la tastiera resta aperta)
    S.fatt.righe[Number(e.target.dataset.nuovo)].nuovo = e.target.value.slice(0, 60);
    salvaFatt();
    const b = $('[data-azione="fatt-conferma"]');
    if (b && !S.fatt.corpo) b.disabled = !prontaPerConferma(S.fatt.righe, saltateDi(S.fatt.righe)) || F.invio;
  }
});

/** Assegna il prodotto alla riga; le altre righe ancora da abbinare con lo stesso testo prendono la stessa scelta. */
function assegna(i, prodotto) {
  const f = S.fatt;
  const r = f.righe[i];
  const stesso = (x) => x.testi.map((t) => t.trim().toUpperCase()).join("|");
  const gemelle = r.prodottoId == null && !eNuova(r)
    ? f.righe.filter((x, k) => k !== i && x.prodottoId == null && !eNuova(x) && !x.saltata && stesso(x) === stesso(r))
    : [];
  for (const x of [r, ...gemelle]) {
    x.prodottoId = prodotto.id;
    x.nuovo = null;
    x.nome = prodotto.nome;
    x.spento = !prodotto.attivo;
    x.cambiata = true;
    x.saltata = false;
  }
  salvaFatt();
  if (gemelle.length) {
    avviso(`${prodotto.nome}: assegnato anche ${gemelle.length === 1 ? "all'altra riga uguale" : `alle altre ${gemelle.length} righe uguali`}.`);
  }
}

// ---------------------------------------------------------------- conferma

async function confermaFattura() {
  const f = S.fatt;
  if (!f || F.invio || f.fase === "esito") return;
  if (!f.corpo) {
    if (!prontaPerConferma(f.righe, saltateDi(f.righe))) return;
    f.corpo = {
      data: f.data,
      righe: f.righe.flatMap((r, i) =>
        r.saltata ? [] : [{
          ...(eNuova(r) ? { nuovo: { nome: r.nuovo.trim().replace(/\s+/g, " ") } } : { prodottoId: r.prodottoId }),
          mezze: r.mezze, // i colli per il costo li ricava il server dalle casse confermate
          testi: r.testi,
          chiave: r.chiave,
          idOp: idOpFattura(f.impronta, i), // indice nella risposta originale: stessa riga, stesso arrivo
        }]
      ),
    };
  }
  // il tentativo si salva prima di partire: dopo una risposta persa si riprova identico, senza modifiche
  f.fase = "invio";
  salvaFatt();
  F.invio = true;
  disegna();
  let r;
  try {
    r = await chiama("fattura/conferma", { metodo: "POST", corpo: f.corpo, tempo: 45000 });
  } catch {
    r = null;
  }
  F.invio = false;
  if (S.fatt !== f) return; // scartata o giorno cambiato nel frattempo
  if (!r || r.stato >= 500 || r.stato === 408 || r.stato === 429) {
    f.incerto = true;
    salvaFatt();
    avviso("Nessuna conferma dal server: riprova. Nessun arrivo verrà registrato due volte.", "errore");
    return disegna();
  }
  if (!r.ok) {
    // 4xx: il server ha rifiutato tutto prima di scrivere; si torna alla revisione
    f.fase = "revisione";
    f.corpo = null;
    f.incerto = false;
    salvaFatt();
    avviso(r.dati?.errore ?? `Errore ${r.stato}`, "errore");
    return disegna();
  }
  const d = r.dati;
  const disc = new Set((d.discordanti ?? []).map((x) => x.idOp));
  const fatte = f.corpo.righe.filter((x) => !disc.has(x.idOp));
  // righe nuove raggruppate per nome (il server riusa lo stesso prodotto), le altre per prodotto
  const chiaveDi = (x) => (x.nuovo ? `n:${x.nuovo.nome.toLowerCase()}` : `p:${x.prodottoId}`);
  const nomi = new Map(f.corpo.righe.map((x) => [chiaveDi(x), x.nuovo ? x.nuovo.nome : nomeProdotto(x.prodottoId) ??
    f.righe.find((y) => y.prodottoId === x.prodottoId)?.nome ?? ""]));
  const perProdotto = new Map();
  for (const x of fatte) perProdotto.set(chiaveDi(x), (perProdotto.get(chiaveDi(x)) ?? 0) + x.mezze);
  // prodotti davvero creati dal server (su un ritento la lista è vuota: erano già stati creati)
  const nuovi = (d.creati ?? []).map((x) => x.nome);
  const creatiMin = new Set(nuovi.map((x) => x.toLowerCase()));
  const spenti = fatte.filter((x) => !x.nuovo).map((x) => x.prodottoId).filter((id, k, v) => v.indexOf(id) === k)
    .filter((id) => spentoDi({ prodottoId: id, spento: f.righe.find((x) => x.prodottoId === id)?.spento })).length;
  f.fase = "esito";
  f.incerto = false;
  f.esito = {
    prodotti: [...perProdotto].map(([k, mezze]) => ({
      nome: nomi.get(k) ?? "",
      mezze,
      nuovo: creatiMin.has((nomi.get(k) ?? "").toLowerCase()),
    })),
    ripetuti: d.ripetuti ?? 0,
    costi: titolare() ? d.costiAggiornati ?? 0 : null,
    discordanti: (d.discordanti ?? []).map((x) => nomeProdotto(x.prodottoId) ?? "prodotto"),
    spenti,
    nuovi,
  };
  ricordaFattura(f.impronta);
  salvaFatt();
  F.importi = [];
  if (titolare()) {
    invalidaT(f.data);
    delete S.T.arrivi[f.data];
    S.T.prodotti = null; // costi a cassa cambiati
  }
  disegna();
  scrollTo({ top: 0 });
  await Promise.all([caricaArrivi(), caricaStato()]); // il catalogo ora comprende i prodotti nuovi
  if (titolare()) caricaSezione();
}

function chiudiFattura() {
  S.fatt = null;
  F.fase = null;
  F.pagine = [];
  F.errore = null;
  F.importi = [];
  salvaFatt();
}

// ---------------------------------------------------------------- disegno

const ICONA_FOTO =
  '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"><path d="M6 15h8l4-6h12l4 6h8v24H6z"/><circle cx="24" cy="26" r="8"/><circle cx="24" cy="26" r="3" fill="currentColor" stroke="none" opacity=".6"/></svg>';

/** In cima alla scheda Arrivi: pulsante FOTO FATTURA, oppure l'esito dell'ultima conferma. */
function testaFattura() {
  const f = S.fatt;
  if (f?.fase === "esito") {
    const e = f.esito;
    const n = e.prodotti.length;
    return `<div class="esito ok fatt-esito">${SVG_OK}<div style="flex:1"><b>FATTURA CARICATA</b>
        <span><span class="grande-n">${num(n)}</span> ${n === 1 ? "prodotto caricato" : "prodotti caricati"} in magazzino</span>
        ${e.spenti ? `<small class="spenti-n">${titolare()
          ? `(${e.spenti} ${e.spenti === 1 ? "spento: accendilo" : "spenti: accendili"} in Gestione per vederli nella conta)`
          : `(${e.spenti} ${e.spenti === 1 ? "prodotto ancora spento" : "prodotti ancora spenti"}: avvisa Raffaele)`}</small>` : ""}</div></div>
      ${e.nuovi?.length ? `<div class="pannello nuovi-p"><h3>Nuovi prodotti aggiunti</h3><p>${esc(e.nuovi.join(", "))}.</p>
        <p class="mini">${titolare() ? "Impostali in Gestione (reparto, soglia, livello pieno): sono spenti, fuori dalla conta." : "Sono spenti e fuori dalla conta: avvisa Raffaele."}</p></div>` : ""}
      <div class="pannello verde"><h3>Dalla fattura</h3>${
      e.prodotti.map((p) => `<div class="linea"><span>${esc(p.nome)}${p.nuovo ? ' <span class="tag-nuovo">NUOVO</span>' : ""}</span><b>${mezzeCasse(p.mezze)}</b></div>`).join("")
    }${e.costi ? `<p class="mini" style="margin-top:8px">Costo a cassa aggiornato da <b>${num(e.costi)}</b> ${e.costi === 1 ? "riga" : "righe"} con importo.</p>` : ""}
      ${e.ripetuti ? `<p class="mini">${num(e.ripetuti)} già registrati prima: nessun doppione.</p>` : ""}</div>
      ${e.discordanti.length ? `<div class="pannello arancio"><h3>Non registrati</h3><p>${esc(e.discordanti.join(", "))}: questa fattura era già stata confermata con altri numeri. Controlla gli arrivi qui sotto.</p></div>` : ""}
      <div class="fattura-azioni"><button class="cta piccola" type="button" data-azione="fatt-chiudi">TORNA AGLI ARRIVI</button></div>`;
  }
  return `<button class="foto-fattura" type="button" data-azione="fatt-foto" aria-label="Foto fattura: fotografa la fattura o la bolla">
      <span class="ff-icona">${ICONA_FOTO}</span>
      <span class="ff-testo"><b>FOTO FATTURA</b><i>Fotografa la bolla: i prodotti si caricano da soli</i></span>
      <span class="ff-angoli" aria-hidden="true"></span></button>`;
}

function vistaFattura() {
  const g = giorno(S.stato.data);
  const sotto = `${maiusc(g.sett)} ${g.g} ${g.mese}`;
  if (F.fase === "pagine") {
    return intestazione("Foto fattura", `${sotto} · ${F.pagine.length === 1 ? "1 pagina" : `${F.pagine.length} pagine`}`) +
      `<div class="pagine">${F.pagine.map((p, k) => `<figure class="pagina"><img src="${p.mini}" alt="Pagina ${k + 1}">
          <figcaption>PAG. ${num(k + 1)}</figcaption>
          <button class="togli" type="button" data-azione="fatt-togli-pagina" data-n="${k}" aria-label="Togli la pagina ${k + 1}">×</button></figure>`).join("")}
        ${F.riducendo ? '<div class="pagina vuota"><div class="anello-car"></div></div>' : ""}
        ${F.pagine.length < MAX_PAGINE && !F.riducendo ? `<button class="pagina vuota" type="button" data-azione="fatt-pagina" aria-label="Aggiungi una pagina"><b>+</b><span>PAGINA</span></button>` : ""}</div>
      <p class="sotto aiuto-foto">Tutta la fattura nell'inquadratura, dritta e con luce. Più pagine: aggiungile prima di leggere.</p>
      <div class="fattura-azioni">
        <button class="cta" type="button" data-azione="fatt-leggi" ${F.pagine.length === 0 || F.riducendo ? "disabled" : ""}>LEGGI LA FATTURA</button>
        <button class="secondario fioco largo" type="button" data-azione="fatt-mano">ANNULLA · INSERISCI A MANO</button></div>`;
  }
  if (F.fase === "lettura") {
    const p = F.pagine[0];
    return intestazione("Lettura in corso…", `${sotto} · ${F.pagine.length === 1 ? "1 pagina" : `${F.pagine.length} pagine`}`) +
      `<div class="lettura" role="status" aria-label="Lettura della fattura in corso">
        <div class="scan-foto">${p ? `<img src="${p.mini}" alt="">` : ""}<span class="scan-griglia"></span><span class="scan-linea"></span>
          <span class="scan-angolo a1"></span><span class="scan-angolo a2"></span><span class="scan-angolo a3"></span><span class="scan-angolo a4"></span></div>
        <b class="lettura-t">LETTURA IN CORSO<span class="puntini"><i>.</i><i>.</i><i>.</i></span></b>
        <span class="lettura-s">Riconosco prodotti, colli e chili. Di solito bastano 10-20 secondi.</span></div>`;
  }
  if (F.fase === "errore") {
    const e = F.errore;
    const riprova = F.pagine.length > 0 && (e.stato === 0 || e.stato >= 500 || e.stato === 408 || e.stato === 429);
    return intestazione("Foto fattura", sotto) +
      `<div class="esito ko">${SVG_KO}<div style="flex:1"><b>${e.stato === 422 ? "FATTURA NON LETTA" : e.stato === 409 ? "GIÀ CARICATA" : "LETTURA NON RIUSCITA"}</b>
        <span>${esc(e.testo)}</span></div></div>
      <div class="fattura-azioni">
        ${riprova ? '<button class="cta" type="button" data-azione="fatt-riprova-lettura">RIPROVA</button>' : ""}
        <button class="secondario largo" type="button" data-azione="fatt-rifai">RIFAI LA FOTO</button>
        <button class="secondario verde largo" type="button" data-azione="fatt-mano">INSERISCI A MANO</button></div>`;
  }
  return vistaRevisione(sotto);
}

function vistaRevisione(sotto) {
  const f = S.fatt;
  const bloccata = f.fase === "invio";
  const saltate = saltateDi(f.righe);
  const daAbbinare = f.righe.filter((r) => !r.saltata && r.prodottoId == null && !eNuova(r)).length;
  const nuove = f.righe.filter((r) => !r.saltata && eNuova(r)).length;
  const senzaCasse = righeDaChiedere(f.righe, saltate).length;
  const pronta = prontaPerConferma(f.righe, saltate);
  const attive = f.righe.filter((r) => !r.saltata);
  const lette = attive.reduce((s, r) => s + (Number.isInteger(r.mezze) ? r.mezze : 0), 0) / 2;
  const diverso = f.totaleColli !== null && Math.abs(lette - f.totaleColli) > 1e-9;
  const prodotti = new Set(attive.filter((r) => r.prodottoId != null || eNuova(r))
    .map((r) => (eNuova(r) ? `n:${r.nuovo.trim().toLowerCase()}` : r.prodottoId))).size;
  const casseT = (m) => mezzeTesto(m);
  const righe = f.righe.map((r, i) => {
    const imp = F.importi[i];
    const spento = spentoDi(r);
    if (r.saltata) {
      return `<div class="voce fatt saltata"><div class="riga"><div class="nome"><b>${esc(r.nome ?? "Riga saltata")}</b><i>${esc(testoLetto(r))}</i></div>
        <span class="etichetta">SALTATA</span>
        <button class="secondario fioco" type="button" data-azione="fatt-ripristina" data-n="${i}" ${bloccata ? "disabled" : ""} aria-label="Ripristina la riga ${esc(testoLetto(r))}">RIPRISTINA</button></div></div>`;
    }
    const nuova = eNuova(r);
    const nessuna = r.prodottoId == null && !nuova;
    const verifica = !nessuna && (r.certezza === "nome" || r.cambiata || nuova);
    const classe = nessuna ? " da-abbinare" : nuova ? " nuova" : !Number.isInteger(r.mezze) ? " sotto-soglia" : "";
    const nomeR = nomeRiga(r) ?? testoLetto(r);
    const sotto = [
      r.kg != null ? `${num(kgTesto(r.kg).replace(/,00$/, ""))} kg` : null,
      imp?.importo != null ? `${euro(imp.importo)}` : null,
      imp?.costoCassa != null && !r.cambiata ? `${euro(imp.costoCassa)}/cassa` : null,
    ].filter(Boolean).join(" · ");
    return `<div class="voce fatt${classe}" style="--i:${i}">
      <div class="riga">
        ${nuova ? `<div class="nome nuovo-n"><span class="tag-nuovo">NUOVO PRODOTTO</span>
          ${titolare() && !bloccata
            ? `<input class="nome-nuovo" type="text" data-nuovo="${i}" value="${esc(r.nuovo)}" maxlength="60" autocomplete="off" aria-label="Nome del prodotto nuovo per ${esc(testoLetto(r))}">`
            : `<b>${esc(r.nuovo)}</b>`}
          <i class="letto">${esc(testoLetto(r))}</i>
          <i class="dati-f">${sotto}${!bloccata ? `<button class="cambia" type="button" data-azione="fatt-scegli" data-n="${i}" aria-label="Scegli un prodotto esistente invece di ${esc(r.nuovo)}">CAMBIA</button>` : ""}</i></div>`
        : `<button class="nome" type="button" data-azione="fatt-scegli" data-n="${i}" ${bloccata ? "disabled" : ""}
          aria-label="${nessuna ? `Abbina la riga ${esc(testoLetto(r))}` : `Cambia prodotto: ${esc(r.nome)}`}">
          ${nessuna ? '<b class="abbina">DA ABBINARE</b>' : `<b>${esc(r.nome)}</b>`}
          ${nessuna || verifica ? `<i class="letto">${esc(testoLetto(r))}</i>` : ""}
          <i class="dati-f">${sotto}${!nessuna && !bloccata ? '<span class="cambia">CAMBIA</span>' : ""}${nessuna && !bloccata ? '<span class="cambia arancio">TOCCA PER SCEGLIERE</span>' : ""}</i>
        </button>`}
        ${Number.isInteger(r.mezze)
          ? `<div class="passo">
          <button class="tondo" type="button" data-azione="fatt-meno" data-n="${i}" aria-label="Mezza cassa in meno di ${esc(nomeR)}" ${bloccata || r.mezze <= 1 ? "disabled" : ""}>−</button>
          <span class="valore" data-flash="f${i}">${num(casseT(r.mezze))}</span>
          <button class="tondo" type="button" data-azione="fatt-piu" data-n="${i}" aria-label="Mezza cassa in più di ${esc(nomeR)}" ${bloccata ? "disabled" : ""}>+</button></div>`
          : `<button class="chiedi-casse" type="button" data-azione="fatt-casse" data-n="${i}" ${bloccata || nessuna ? "disabled" : ""} aria-label="Quante casse di ${esc(nomeR)}">
              <b>?</b><span>CASSE</span></button>`}
      </div>
      ${spento && titolare() ? `<div class="extra"><button class="etichetta spento-t" type="button" data-azione="fatt-spento" data-id="${r.prodottoId}" aria-label="Apri la scheda di ${esc(r.nome)}">PRODOTTO SPENTO · ACCENDILO IN GESTIONE</button></div>` : ""}
    </div>`;
  }).join("");
  const mancano = [
    daAbbinare ? `${daAbbinare} da abbinare` : null,
    nuove ? `${nuove} ${nuove === 1 ? "nuovo" : "nuovi"}` : null,
    senzaCasse ? `${senzaCasse} senza casse` : null,
  ].filter(Boolean).join(" · ");
  return intestazione("Fattura letta", `${sotto} · controlla e conferma`) +
    `<div class="fatt-quadro">
      <div class="fq-cella${diverso ? " arancio" : " ok"}"><i>COLLI LETTI</i><b>${num(mezzeTesto(lette * 2))}<small> / ${f.totaleColli === null ? "–" : num(f.totaleColli)}</small></b><em>${f.totaleColli === null ? "totale fattura non letto" : diverso ? "diverso dal totale fattura" : "uguale al totale fattura"}</em></div>
      <div class="fq-cella"><i>PRODOTTI</i><b>${num(prodotti)}</b><em>${mancano || "tutto abbinato"}</em></div>
    </div>
    ${diverso ? `<p class="avviso-totale" role="status">Totale fattura <b>${num(f.totaleColli)}</b> colli, righe <b>${num(mezzeTesto(lette * 2))}</b>: controlla che non manchi una riga.</p>` : ""}
    <div class="elenco">${righe}</div>
    <div class="fattura-azioni conferma-f">
      ${f.incerto
        ? `<div class="esito ko">${SVG_KO}<div style="flex:1"><b>CONFERMA NON ARRIVATA</b><span>Riprova: le righe già registrate non si ripetono.</span></div></div>`
        : ""}
      <button class="cta" type="button" data-azione="fatt-conferma" ${(!pronta && !f.corpo) || F.invio ? "disabled" : ""}>
        ${F.invio ? "INVIO IN CORSO…" : f.incerto ? "RIPROVA LA CONFERMA" : `CONFERMA TUTTO${pronta ? ` · ${num(prodotti)}` : ""}`}</button>
      ${!pronta && !f.corpo ? `<p class="manca">${esc(daAbbinare || senzaCasse ? `Prima: ${[daAbbinare ? `${daAbbinare} da abbinare` : null, senzaCasse ? `${senzaCasse} senza casse` : null].filter(Boolean).join(" · ")}.` : attive.some(eNuova) ? "Scrivi il nome dei prodotti nuovi." : "Nessuna riga da caricare.")}</p>` : ""}
      <button class="secondario fioco largo" type="button" data-azione="fatt-scarta" ${F.invio ? "disabled" : ""}>SCARTA LA FATTURA</button></div>`;
}

// ---------------------------------------------------------------- tocchi

function aggiornaDomanda() {
  const v = $("#v-domanda");
  if (!v) return;
  v.textContent = mezzeTesto(F.domanda.mezze);
  $("#u-domanda").textContent = F.domanda.mezze === 2 ? "cassa" : "casse";
  v.classList.remove("acceso");
  void v.offsetWidth;
  v.classList.add("acceso");
}

function toccoFattura(az, b) {
  const n = Number(b.dataset.n);
  const f = S.fatt;
  const modificabile = f && f.fase === "revisione" && !F.invio;
  switch (az) {
    case "fatt-foto":
    case "fatt-pagina":
      return apriSelettoreFoto();
    case "fatt-rifai":
      F.pagine = [];
      F.errore = null;
      F.fase = null;
      disegna();
      return apriSelettoreFoto();
    case "fatt-togli-pagina":
      F.pagine.splice(n, 1);
      if (F.pagine.length === 0) F.fase = null;
      return disegna();
    case "fatt-leggi":
      if (doppio("fatt-leggi")) return;
      return void controllaELeggi();
    case "fatt-riprova-lettura":
      if (doppio("fatt-riprova")) return; // chiave propria: un RIPROVA subito dopo un errore veloce non va perso
      return void leggiFatturaFoto();
    case "fatt-leggi-ok":
      if (doppio("fatt-leggi")) return;
      $("#finestra").close();
      return void leggiFatturaFoto();
    case "fatt-mano":
      F.fase = null;
      F.pagine = [];
      F.errore = null;
      disegna();
      return $("#arrivi-a-mano")?.scrollIntoView({ block: "start" });
    case "fatt-scegli":
      if (!modificabile) return;
      if (!S.stato.catalogo) {
        // /stato di una versione precedente in memoria: si rilegge il catalogo prima di aprire l'elenco
        return void caricaStato().then(() => S.fatt?.fase === "revisione" && scegliProdotto(n));
      }
      return scegliProdotto(n);
    case "fatt-sel": {
      const i = F.scelta?.i;
      if (!modificabile || i == null) return;
      const p = prodottiScelta().find((x) => x.id === Number(b.dataset.id));
      if (!p) return;
      F.scelta = null;
      $("#finestra").close();
      assegna(i, p);
      disegna();
      return prossimaDomanda();
    }
    case "fatt-salta":
      if (!modificabile) return;
      f.righe[n].saltata = true;
      salvaFatt();
      F.scelta = null;
      $("#finestra").close();
      disegna();
      return prossimaDomanda();
    case "fatt-ripristina":
      if (!modificabile) return;
      f.righe[n].saltata = false;
      salvaFatt();
      disegna();
      if (f.righe[n].prodottoId != null && !Number.isInteger(f.righe[n].mezze)) chiediCasse(n);
      return;
    case "fatt-tieni-nuovo": {
      if (!modificabile) return;
      const r = f.righe[n];
      if (!r.nomeProposto) return;
      // anche le altre righe da abbinare con lo stesso testo (es. tre righe CIPOLLE): stesso prodotto nuovo
      const stesso = (x) => x.testi.map((t) => t.trim().toUpperCase()).join("|");
      const gemelle = f.righe.filter((x, k) =>
        k !== n && x.prodottoId == null && !eNuova(x) && !x.saltata && x.nomeProposto && stesso(x) === stesso(r)
      );
      for (const x of [r, ...gemelle]) {
        x.prodottoId = null;
        x.nome = null;
        x.spento = false;
        x.nuovo = x.nomeProposto;
      }
      if (gemelle.length) {
        avviso(`${r.nomeProposto}: nuovo anche ${gemelle.length === 1 ? "per l'altra riga uguale" : `per le altre ${gemelle.length} righe uguali`}.`);
      }
      salvaFatt();
      F.scelta = null;
      $("#finestra").close();
      disegna();
      return prossimaDomanda();
    }
    case "fatt-casse":
      if (!modificabile) return;
      return chiediCasse(n);
    case "fatt-piu":
    case "fatt-meno": {
      if (!modificabile) return;
      const r = f.righe[n];
      r.mezze = Math.max(1, r.mezze + (az === "fatt-piu" ? 1 : -1));
      salvaFatt();
      S.accesi.add(`f${n}`);
      return disegna();
    }
    case "fatt-d-piu":
    case "fatt-d-meno":
      if (!F.domanda) return;
      F.domanda.mezze = Math.max(1, F.domanda.mezze + (az === "fatt-d-piu" ? 1 : -1));
      return aggiornaDomanda();
    case "fatt-d-ok":
    case "fatt-d-salta": {
      if (!F.domanda || !modificabile) return;
      if (doppio(`${az}|${F.domanda.i}`)) return;
      const r = f.righe[F.domanda.i];
      if (az === "fatt-d-ok") r.mezze = F.domanda.mezze;
      else r.saltata = true;
      S.accesi.add(`f${F.domanda.i}`);
      salvaFatt();
      F.domanda = null;
      disegna();
      const [prossima] = righeDaChiedere(f.righe, saltateDi(f.righe));
      if (prossima === undefined) return $("#finestra").close();
      return chiediCasse(prossima);
    }
    case "fatt-conferma":
      if (doppio("fatt-conferma")) return;
      return void confermaFattura();
    case "fatt-scarta":
      F.domanda = null;
      F.scelta = null;
      return apriFinestra(`<h2 class="rosso">SCARTARE LA FATTURA?</h2>
        <p class="conferma-testo">${f?.incerto ? "La conferma potrebbe essere già arrivata: controlla gli arrivi dopo. " : ""}Le scelte fatte su questa fattura si perdono. Gli arrivi già registrati restano.</p>
        <div class="fila"><button class="secondario" type="button" data-azione="annulla">TORNA</button>
          <button class="secondario rosso pieno" type="button" data-azione="fatt-scarta-ok">SCARTA</button></div>`);
    case "fatt-scarta-ok":
      if (F.invio) return;
      $("#finestra").close();
      chiudiFattura();
      disegna();
      return void caricaArrivi();
    case "fatt-chiudi":
      chiudiFattura();
      disegna();
      return scrollTo({ top: 0 });
    case "fatt-spento":
      if (!titolare()) return;
      if (S.T.prodotti) return schedaProdotto(Number(b.dataset.id));
      caricaAnagrafiche().then(() => schedaProdotto(Number(b.dataset.id)));
      return;
  }
}

// ------------------------------------------------------------------ vista Laboratorio

function salvaLab() {
  salva("mag-lab-bozza", S.lab);
}

function scegliPreparato(id) {
  const ricette = S.stato.ricette.filter((r) => r.preparatoId === id);
  S.lab = {
    sel: id,
    ingr: ricette.map((r) => ({ prodottoId: r.prodottoId, kg: r.grammi / 1000, origine: "magazzino" })),
    pezzi: 0,
  };
  salvaLab();
}

function vistaLab() {
  const st = S.stato;
  const prep = st.preparati.find((p) => p.id === S.lab.sel);
  const oggi = S.lavOggi.data === st.data ? S.lavOggi.voci : [];
  const nome = (id) => st.prodotti.find((p) => p.id === id)?.nome ?? "";
  const valide = S.lab.ingr.filter((i) => i.kg > 0);
  const liberi = st.prodotti.filter((p) => !S.lab.ingr.some((i) => i.prodottoId === p.id));
  const g = giorno(st.data);
  let corpo = "";
  if (prep) {
    corpo = `<div class="blocco">INGREDIENTI</div>` +
      S.lab.ingr.map((i, n) => `<div class="voce ingrediente${i.kg === 0 ? " da-contare" : ""}"><div class="riga">
        <div class="nome"><b>${esc(nome(i.prodottoId))}</b><i>${i.kg === 0 ? "escluso" : i.origine === "acquisto" ? "comprato apposta" : "preso dal magazzino"}</i></div>
        <div class="passo">
          <button class="tondo" type="button" data-azione="ing-meno" data-n="${n}" aria-label="Meno 0,25 kg di ${esc(nome(i.prodottoId))}" ${i.kg <= 0 ? "disabled" : ""}>−</button>
          <span class="valore kg" data-flash="i${n}"><span>${num(kgTesto(i.kg))}</span><small>kg</small></span>
          <button class="tondo" type="button" data-azione="ing-piu" data-n="${n}" aria-label="Più 0,25 kg di ${esc(nome(i.prodottoId))}">+</button>
        </div></div>
        <div class="extra"><div class="interruttore" role="group" aria-label="Origine">
          <button type="button" data-azione="ing-orig" data-n="${n}" data-o="magazzino" aria-pressed="${i.origine === "magazzino"}">DAL MAGAZZINO</button>
          <button type="button" class="acq" data-azione="ing-orig" data-n="${n}" data-o="acquisto" aria-pressed="${i.origine === "acquisto"}">COMPRATO</button>
        </div></div></div>`).join("") +
      (liberi.length
        ? `<div class="voce"><div class="riga"><select class="selettore" data-azione="ing-aggiungi" aria-label="Aggiungi ingrediente">
            <option value="">+ Aggiungi ingrediente…</option>
            ${liberi.map((p) => `<option value="${p.id}">${esc(p.nome)}</option>`).join("")}</select></div></div>`
        : "") +
      `<div class="blocco">PRODOTTI</div>
       <div class="voce${S.lab.pezzi > 0 ? "" : " da-contare"}"><div class="riga">
        <div class="nome"><b>${maiusc(unitaPlur(prep.unita, 2))} uscite</b><i>pronte per il banco</i></div>
        <div class="passo">
          <button class="tondo" type="button" data-azione="pz-meno" aria-label="Meno ${esc(unitaPlur(prep.unita, 2))} di ${esc(prep.nome)}" ${S.lab.pezzi <= 0 ? "disabled" : ""}>−</button>
          <span class="valore" data-flash="pezzi">${num(S.lab.pezzi)}</span>
          <button class="tondo" type="button" data-azione="pz-piu" aria-label="Più ${esc(unitaPlur(prep.unita, 2))} di ${esc(prep.nome)}">+</button>
        </div></div></div>
       <button class="cta" type="button" data-azione="lab-salva" style="margin-top:10px" ${S.lab.pezzi < 1 || valide.length === 0 ? "disabled" : ""}>SALVA LAVORAZIONE</button>`;
  } else {
    corpo = `<div class="pannello"><p class="vuoto-testo">Scegli cosa hai preparato: gli ingredienti abituali si compilano da soli.</p></div>`;
  }
  return intestazione("Laboratorio", `${maiusc(g.sett)} ${g.g} ${g.mese} · preparati del giorno`) +
    `<div class="scelte">${st.preparati.map((p) =>
      `<button class="scelta" type="button" data-azione="prep" data-id="${p.id}" aria-pressed="${p.id === S.lab.sel}"><b>${esc(p.nome)}</b><i>${esc(p.unita).toUpperCase()}</i></button>`
    ).join("")}</div>` +
    `<div class="elenco">${corpo}
      ${oggi.length
        ? `<div class="pannello verde" style="margin:16px 0 8px"><h3>Fatte oggi</h3>${
          oggi.map((v) => `<div class="linea"><span>${esc(v.nome)} · ${v.pezzi} ${unitaPlur(v.unita, v.pezzi)}</span>
            ${inCoda(`lav|${v.idOp}`) ? '<span class="non-inviato">NON INVIATO</span>' : '<b style="color:var(--lime)">SALVATA</b>'}</div>`).join("")
        }</div>`
        : ""}
    </div>`;
}

function salvaLavorazione() {
  const prep = S.stato.preparati.find((p) => p.id === S.lab.sel);
  const ingredienti = S.lab.ingr.filter((i) => i.kg > 0)
    .map((i) => ({ prodottoId: i.prodottoId, grammi: Math.round(i.kg * 1000), origine: i.origine }));
  if (!prep || S.lab.pezzi < 1 || ingredienti.length === 0) return;
  const idOp = crypto.randomUUID();
  accoda({
    chiave: `lav|${idOp}`,
    rotta: "lavorazione",
    corpo: { data: S.stato.data, preparatoId: prep.id, pezzi: S.lab.pezzi, ingredienti, idOp },
  });
  if (S.lavOggi.data !== S.stato.data) S.lavOggi = { data: S.stato.data, voci: [] };
  S.lavOggi.voci.unshift({ idOp, nome: prep.nome, pezzi: S.lab.pezzi, unita: prep.unita });
  salva("mag-lav", S.lavOggi);
  S.lab = { sel: null, ingr: [], pezzi: 0 };
  salvaLab();
  avviso(`${prep.nome}: lavorazione salvata.`);
}

// ------------------------------------------------------------------ titolare: caricamenti

/** Richieste in parallelo, al massimo n alla volta (le Giornate leggono 7-8 giorni). */
async function aGruppi(voci, n, fn) {
  const out = new Array(voci.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, voci.length) }, async () => {
    while (i < voci.length) {
      const k = i++;
      out[k] = await fn(voci[k]);
    }
  }));
  return out;
}

const ripetere = new Set(); // letture chieste mentre la stessa era in corso: si rifanno subito dopo

async function leggiT(chiave, fn) {
  if (!titolare()) return;
  if (S.T.caricando.has(chiave)) {
    // una lettura partita prima di una scrittura può riportare dati vecchi: si rilegge alla fine
    ripetere.add(chiave);
    return;
  }
  S.T.caricando.add(chiave);
  try {
    do {
      ripetere.delete(chiave);
      await fn();
    } while (ripetere.has(chiave));
    delete S.T.errori[chiave];
  } catch (e) {
    S.T.errori[chiave] = e?.message && !/abort|fetch/i.test(e.message) ? e.message : "Serve la rete per leggere i dati.";
  } finally {
    S.T.caricando.delete(chiave);
    ripetere.delete(chiave);
  }
  disegna();
}

/** Risposta ok o eccezione col messaggio del server. */
async function leggiOk(rotta, opz) {
  const r = await chiama(rotta, opz);
  if (!r.ok) throw new Error(r.dati?.errore ?? `Errore ${r.stato}`);
  return r.dati;
}

/** /stato di un giorno passato (titolare): righe e stato della conta, per buttato del giorno e Giornate. */
async function statoDel(data, forza = false) {
  // la giornata di oggi cambia sotto gli occhi (conta, chiusura): si rilegge sempre
  if (!forza && data !== S.stato?.data && S.T.stati[data]) return S.T.stati[data];
  const d = await leggiOk("stato", { query: { data } });
  S.T.stati[data] = { conta: d.conta, righe: d.righe };
  return S.T.stati[data];
}

async function caricaAnagrafiche() {
  await leggiT("anagrafiche", async () => {
    const [p, r] = await Promise.all([leggiOk("prodotti"), leggiOk("preparati")]);
    S.T.prodotti = p.prodotti;
    S.T.preparati = r.preparati;
    S.T.ricette = r.ricette;
  });
}

async function caricaQuadro(forza = false) {
  const n = S.T.periodo;
  // oltre un minuto si rilegge (la conta di oggi può essere cambiata), mostrando intanto i dati di prima
  if (!forza && S.T.quadro[n] && Date.now() - S.T.quadro[n]._letto < 60000) return;
  await leggiT(`quadro${n}`, async () => {
    const [q] = await Promise.all([
      leggiOk("quadro", { query: { giorni: String(n) } }),
      S.T.prodotti ? null : leggiOk("prodotti").then((d) => (S.T.prodotti = d.prodotti)),
      S.T.preparati ? null : leggiOk("preparati").then((d) => {
        S.T.preparati = d.preparati;
        S.T.ricette = d.ricette;
      }),
    ]);
    q._letto = Date.now();
    S.T.anima = !S.T.quadro[n]; // le barre crescono alla prima lettura, non a ogni aggiornamento
    S.T.quadro[n] = q;
  });
}

/** Ultimi 8 giorni (domeniche escluse): conta e arrivi di ciascuno. */
const giorniGiornate = () => lavorativi(spostaData(S.stato.data, -8), S.stato.data).reverse();

async function caricaGiornate(forza = false) {
  await leggiT("giornate", async () => {
    await aGruppi(giorniGiornate(), 4, async (d) => {
      await statoDel(d, forza);
      if (forza || d === S.stato.data || !S.T.arrivi[d]) S.T.arrivi[d] = (await leggiOk("arrivi", { query: { data: d } })).arrivi;
    });
    if (!S.T.prodotti) S.T.prodotti = (await leggiOk("prodotti")).prodotti;
  });
}

async function caricaConfig() {
  await leggiT("config", async () => {
    S.T.config = (await leggiOk("config")).config;
  });
}

/** Dopo una scrittura: il quadro e le giornate si rileggono alla prossima apertura. */
function invalidaT(data) {
  S.T.quadro = {};
  if (data) delete S.T.stati[data];
  else S.T.stati = {};
}

function caricaSezione() {
  if (!titolare()) return;
  if (S.tab === "quadro") return void caricaQuadro();
  if (S.tab !== "gestione") return;
  if (S.sez === "giornate") return void caricaGiornate();
  if (S.sez === "impostazioni") return void caricaConfig();
  if (!S.T.prodotti || !S.T.preparati) caricaAnagrafiche();
}

// ------------------------------------------------------------------ titolare: quadro

const GG = ["DOM", "LUN", "MAR", "MER", "GIO", "VEN", "SAB"];
const ggDi = (data) => GG[new Date(`${data}T12:00:00Z`).getUTCDay()];
const ddmm = (data) => `${data.slice(8, 10)}/${data.slice(5, 7)}`;

function attesa(testo = "LETTURA DEI DATI") {
  return `<div class="caricamento piccolo"><div class="anello-car"></div><p>${esc(testo)}</p></div>`;
}

/** Lettura che alimenta la sezione aperta: il suo errore è l'unico da mostrare lì. */
function chiaveSezione() {
  if (S.tab === "quadro") return `quadro${S.T.periodo}`;
  if (S.sez === "giornate") return S.T.edit ? "correggi" : "giornate";
  if (S.sez === "impostazioni") return "config";
  return "anagrafiche";
}
const erroreSez = () => S.T.errori[chiaveSezione()] ?? null;

function erroreT() {
  const err = erroreSez();
  return err
    ? `<div class="pannello rosso" role="alert"><h3>Dati non letti</h3><p>${esc(err)}</p>
       <button class="secondario largo" type="button" data-azione="t-ricarica" style="margin-top:10px">RIPROVA</button></div>`
    : "";
}

function kpi(etichetta, valore, nota, classe = "", sotto = "") {
  return `<div class="kpi ${classe}"><i>${esc(etichetta)}</i><b>${num(valore)}</b><em>${nota}</em>${sotto}</div>`;
}

const notaPiccola = (t) => `<small class="nota">${esc(t)}</small>`;

/** Grafico a barre impilate (venduto sotto, buttato sopra), disegnato a mano in SVG. */
function grafico(barre, giorni) {
  if (barre.length === 0) return '<p class="vuoto-testo">Nessuna conta chiusa nel periodo.</p>';
  const W = 340, H = 178, alto = 22, basso = 24, sx = 26;
  const area = H - alto - basso;
  const max = Math.max(1, ...barre.map((b) => b.venduto + (b.buttato ?? 0)));
  const passo = max <= 4 ? 1 : max <= 10 ? 2 : max <= 25 ? 5 : 10;
  const tetto = Math.ceil(max / passo) * passo;
  const y = (v) => alto + area - (v / tetto) * area;
  const n = barre.length;
  const slot = (W - sx) / n;
  const lb = Math.max(3, Math.min(30, slot * (n > 12 ? 0.72 : 0.62)));
  const fitto = n > 12;
  const media = barre.reduce((s, b) => s + b.venduto, 0) / n;
  let griglia = "";
  for (let v = 0; v <= tetto; v += passo) {
    griglia += `<line x1="${sx}" x2="${W}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="griglia${v === 0 ? " base" : ""}"/>
      <text x="${sx - 6}" y="${(y(v) + 4).toFixed(1)}" class="asse" text-anchor="end">${v}</text>`;
  }
  const colonne = barre.map((b, i) => {
    const x = sx + slot * i + (slot - lb) / 2;
    const hv = (b.venduto / tetto) * area, hb = ((b.buttato ?? 0) / tetto) * area;
    const cima = y(b.venduto + (b.buttato ?? 0));
    const etich = !fitto || i % 5 === 0 || i === n - 1;
    const dettaglio = `${ggDi(b.data)} ${ddmm(b.data)}: venduto ${casseTesto(b.venduto)}${
      b.buttato === null ? "" : `, buttato ${casseTesto(b.buttato)}`
    } ${(b.buttato ?? b.venduto) <= 1 ? "cassa" : "casse"}${b.nd.length ? ` (n.d. per ${b.nd.join(", ")})` : ""}`;
    return `<g class="colonna" style="--ritardo:${(i * (fitto ? 25 : 70))}ms"><title>${esc(dettaglio)}</title>
      <rect x="${x.toFixed(1)}" y="${y(b.venduto).toFixed(1)}" width="${lb.toFixed(1)}" height="${Math.max(0, hv).toFixed(1)}" rx="${fitto ? 1.5 : 4}" class="b-venduto"/>
      ${hb > 0 ? `<rect x="${x.toFixed(1)}" y="${cima.toFixed(1)}" width="${lb.toFixed(1)}" height="${hb.toFixed(1)}" rx="${fitto ? 1.5 : 3}" class="b-buttato"/>` : ""}
      ${!fitto ? `<text x="${(x + lb / 2).toFixed(1)}" y="${(cima - 6).toFixed(1)}" class="val" text-anchor="middle">${esc(casseTesto(b.venduto))}</text>` : ""}
      ${b.nd.length ? `<circle cx="${(x + lb / 2).toFixed(1)}" cy="${(H - basso + 18).toFixed(1)}" r="2.6" class="punto-nd"/>` : ""}
      </g>
      ${etich ? `<text x="${(x + lb / 2).toFixed(1)}" y="${H - basso + 13}" class="giorno" text-anchor="middle">${esc(fitto ? ddmm(b.data) : ggDi(b.data))}</text>` : ""}`;
  }).join("");
  const ym = y(media).toFixed(1);
  return `<svg class="grafico${S.T.anima ? " cresci" : ""}" viewBox="0 0 ${W} ${H}" role="img"
      aria-label="Venduto e buttato per giorno, ultimi ${giorni} giorni">
    <defs>
      <linearGradient id="g-venduto" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#0aa7c9"/><stop offset="1" stop-color="#3ff0ff"/></linearGradient>
      <linearGradient id="g-buttato" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#c2410c"/><stop offset="1" stop-color="#ff9a3c"/></linearGradient>
      <filter id="g-alone" x="-50%" y="-20%" width="200%" height="140%"><feGaussianBlur stdDeviation="2.4" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    </defs>
    ${griglia}${colonne}
    <line x1="${sx}" x2="${W}" y1="${ym}" y2="${ym}" class="media"/>
  </svg>`;
}

function vistaQuadro() {
  const n = S.T.periodo;
  const q = S.T.quadro[n];
  const testa = intestazione(`Quadro · ultimi ${n} giorni`, "Venduto ricavato dalla conta (stima)") +
    `<div class="segmenti due" role="group" aria-label="Periodo">
      ${[7, 30].map((g) => `<button type="button" data-azione="periodo" data-id="${g}" aria-pressed="${n === g}">${g} GIORNI</button>`).join("")}
    </div>`;
  if (!q || !S.T.prodotti) return testa + erroreT() + (erroreSez() ? "" : attesa());
  const x = aggregaQuadro(q, S.T.prodotti);
  const ignorati = S.ignorati;
  const sugg = visibili(q.suggerimenti, S.T.prodotti, ignorati, Date.now());
  const maxEuro = Math.max(1, ...x.spreco.map((s) => s.euro ?? 0));
  const ndGiorni = x.barre.filter((b) => b.nd.length);
  const conteNota = x.conte.totale === 0
    ? "nessun giorno lavorativo"
    : x.conte.fatte === x.conte.totale
    ? "tutte chiuse"
    : `${x.conte.totale - x.conte.fatte} non chiuse`;
  const oggiAperta = q.giornate?.find((g) => g.data === q.a)?.conta !== "chiusa" && giornoConsegna(q.a) !== null;
  return testa + erroreT() +
    `<div class="kpis">
      ${kpi("ACQUISTATO", casseTesto(x.acquistato), `casse · ${esc(euro(x.acquistatoEuro))}`, "",
        (x.costoMancanteAcq.length ? notaPiccola(`costo mancante per: ${x.costoMancanteAcq.join(", ")}`) : "") +
          '<small class="nota fioca">valori al costo attuale</small>')}
      ${kpi("VENDUTO", casseTesto(x.venduto), "casse stimate", "verde",
        x.vendutoNd.length ? notaPiccola(`n.d. per: ${x.vendutoNd.join(", ")} (conta mancante o venduto negativo, escluso dal totale)`) : "")}
      ${kpi("BUTTATO", casseTesto(x.buttato),
        `<span class="rosso">${x.buttatoPercento === null ? "n.d." : `${esc(String(x.buttatoPercento).replace(".", ","))}%`} · ${esc(euro(x.buttatoEuro))}</span>`,
        "rosso", x.costoMancanteButt.length ? notaPiccola(`costo mancante per: ${x.costoMancanteButt.join(", ")}`) : "")}
      ${kpi("CONTE FATTE", `${x.conte.fatte}/${x.conte.totale}`, esc(conteNota), x.conte.fatte === x.conte.totale ? "verde" : "arancio",
        oggiAperta ? notaPiccola("la conta di oggi non è ancora chiusa") : "")}
    </div>
    <div class="pannello grafico-p"><h3>Venduto e spreco per giorno</h3>${grafico(x.barre, n)}
      <div class="legenda"><span><i class="l-v"></i>venduto</span><span><i class="l-b"></i>buttato</span><span><i class="l-m"></i>media ${esc(casseTesto(x.barre.length ? x.barre.reduce((t, b) => t + b.venduto, 0) / x.barre.length : 0))}</span>
        <span class="unita">casse</span></div>
      ${ndGiorni.length
        ? `<p class="nota-grafico"><i class="punto-nd-l"></i>Venduto n.d. (escluso dalla barra) il ${
          ndGiorni.map((b) => `${ddmm(b.data)} per ${b.nd.join(", ")}`).map(esc).join("; ")
        }.</p>`
        : ""}
      ${x.barre.some((b) => b.buttato === null) ? '<p class="nota-grafico">Buttato non letto per qualche giorno: riprova con la rete.</p>' : ""}
    </div>` +
    sugg.map((s) => {
      const l = leggiSuggerimento(s, S.T.prodotti);
      return `<div class="suggerimento"><b>SUGGERIMENTO DI JARVIS</b><p>${esc(s)}</p>
        <div class="fila-azioni">
          ${l.prodotto ? `<button class="secondario" type="button" data-azione="sugg-cambia" data-id="${l.prodotto.id}" data-testo="${esc(s)}" aria-label="Cambia ${esc(l.prodotto.nome)}">CAMBIA</button>` : ""}
          <button class="secondario fioco" type="button" data-azione="sugg-ignora" data-chiave="${esc(l.chiave)}" aria-label="Ignora per 7 giorni il suggerimento su ${esc(l.prodotto?.nome ?? "")}">IGNORA</button>
        </div></div>`;
    }).join("") +
    `<div class="pannello"><h3>Più spreco in euro</h3>${
      x.spreco.length
        ? x.spreco.slice(0, 6).map((s) => `<div class="classifica">
            <div class="linea"><span>${esc(s.nome)} <small>${esc(casseTesto(s.casse))} ${s.casse <= 1 ? "cassa" : "casse"}${s.percento != null ? ` · ${s.percento}%` : ""}</small></span>
              <b class="${s.euro === null ? "nd" : "arancio"}">${s.euro === null ? "n.d." : esc(euro(s.euro))}</b></div>
            <div class="barretta"><span class="${S.T.anima ? "cresci-x" : ""}" style="width:${s.euro === null ? 0 : Math.max(3, (s.euro / maxEuro) * 100).toFixed(1)}%"></span></div>
            ${s.euro === null ? `<small class="nota">costo mancante per: ${esc(s.nome)}</small>` : ""}</div>`).join("")
        : '<p class="vuoto-testo">Niente buttato nel periodo. Raro, e gradito.</p>'
    }</div>` +
    (q.preparati.length
      ? `<div class="pannello verde"><h3>Laboratorio · costo per pezzo</h3>${
        q.preparati.map((p) => {
          const unita = S.T.preparati?.find((x) => x.id === p.id)?.unita ?? "busta";
          const mancano = p.costoPezzo === null ? costoMancantePer(p.id, S.T.ricette, S.T.prodotti) : [];
          return `<div class="prep-riga"><div class="linea"><span>${esc(p.nome)}</span>
              <b class="${p.costoPezzo === null ? "nd" : ""}">${p.costoPezzo === null ? "n.d." : `${esc(euro(p.costoPezzo, 2))}<small>/pz</small>`}</b></div>
            <div class="mini">fatti <b>${num(p.fatti)}</b> · venduti <b>${p.venduti === null || p.venduti < 0 ? "n.d." : num(p.venduti)}</b> · buttati <b class="${p.buttati ? "rosso" : ""}">${num(p.buttati)}</b> ${esc(unitaPlur(unita, 2))}</div>
            ${p.costoPezzo === null
              ? `<small class="nota">${mancano.length ? `costo mancante per: ${esc(mancano.join(", "))}` : "nessuna lavorazione negli ultimi 30 giorni"}</small>`
              : ""}</div>`;
        }).join("")
      }<p class="nota-grafico">Costo medio sulle lavorazioni degli ultimi 30 giorni.</p></div>`
      : "") +
    (q.avvisi.length
      ? `<div class="pannello arancio"><h3>Da controllare</h3>${q.avvisi.map((a) => `<p class="avviso-riga">${esc(a)}</p>`).join("")}</div>`
      : "");
}

// ------------------------------------------------------------------ titolare: gestione

const SEZIONI = [
  { id: "prodotti", nome: "PRODOTTI" },
  { id: "preparati", nome: "PREPARATI" },
  { id: "giornate", nome: "GIORNATE" },
  { id: "impostazioni", nome: "IMPOSTA" },
];

function vistaGestione() {
  if (!SEZIONI.some((x) => x.id === S.sez)) S.sez = "prodotti";
  const nav = `<div class="segmenti" role="group" aria-label="Sezione">${
    SEZIONI.map((x) => `<button type="button" data-azione="sez" data-id="${x.id}" aria-pressed="${S.sez === x.id}">${x.nome}</button>`).join("")
  }</div>`;
  const corpo = S.sez === "preparati"
    ? vistaPreparatiT()
    : S.sez === "giornate" && S.T.edit
    ? vistaCorreggi()
    : S.sez === "giornate"
    ? vistaGiornate()
    : S.sez === "impostazioni"
    ? vistaImpostazioni()
    : vistaProdottiT();
  return nav + erroreT() + corpo;
}

const mezzeT = (m) => `${mezzeTesto(m)} ${m === 2 ? "cassa" : "casse"}`;

function vistaProdottiT() {
  const testa = intestazione("Prodotti", "Soglie, livelli pieni, costi e pesi");
  if (!S.T.prodotti) return testa + (erroreSez() ? "" : attesa());
  const lista = [...S.T.prodotti].sort((a, b) =>
    (b.attivo - a.attivo) || (a.ordineVista ?? 1e9) - (b.ordineVista ?? 1e9) || a.nome.localeCompare(b.nome, "it")
  );
  return testa + `<div class="elenco">${lista.map((p) => {
    const manca = [p.costoCassa === null ? "costo" : null, p.kgCassa === null ? "peso" : null].filter(Boolean);
    return `<button class="voce scheda-voce${p.attivo ? "" : " spenta"}${manca.length ? " sotto-soglia" : ""}" type="button" data-azione="apri-prodotto" data-id="${p.id}" aria-label="Modifica ${esc(p.nome)}">
      <div class="riga"><div class="nome"><b>${esc(p.nome)}</b>
        <i>${esc(p.reparto)} · soglia ${esc(mezzeTesto(p.soglia))} · pieno ${esc(mezzeT(p.pieno))}</i>
        <i class="dati">${p.costoCassa === null ? '<span class="arancio">costo mancante</span>' : `${esc(euro(p.costoCassa, 2))}/cassa`} · ${
          p.kgCassa === null ? '<span class="arancio">peso mancante</span>' : `${esc(String(p.kgCassa).replace(".", ","))} kg`
        }</i></div>
        ${p.attivo ? "" : '<span class="etichetta">SPENTO</span>'}<span class="freccia" aria-hidden="true">›</span></div></button>`;
  }).join("")}
    <button class="cta piccola" type="button" data-azione="nuovo-prodotto" style="margin-top:8px">+ NUOVO PRODOTTO</button></div>`;
}

function vistaPreparatiT() {
  const testa = intestazione("Preparati", "Livelli e ingredienti abituali del laboratorio");
  if (!S.T.preparati || !S.T.prodotti) return testa + (erroreSez() ? "" : attesa());
  const nome = (id) => S.T.prodotti.find((p) => p.id === id)?.nome ?? "?";
  return testa + `<div class="elenco">${[...S.T.preparati].sort((a, b) => (b.attivo - a.attivo) || a.nome.localeCompare(b.nome, "it")).map((p) => {
    const ingr = S.T.ricette.filter((r) => r.preparatoId === p.id);
    return `<button class="voce scheda-voce${p.attivo ? "" : " spenta"}" type="button" data-azione="apri-preparato" data-id="${p.id}" aria-label="Modifica ${esc(p.nome)}">
      <div class="riga"><div class="nome"><b>${esc(p.nome)}</b>
        <i>${esc(p.unita)} · soglia ${num(p.soglia)} · pieno ${num(p.pieno)} pezzi</i>
        <i class="dati">${ingr.length ? ingr.map((r) => `${esc(nome(r.prodottoId))} ${esc(kgTesto(r.grammi / 1000))} kg`).join(" · ") : "nessun ingrediente abituale"}</i></div>
        ${p.attivo ? "" : '<span class="etichetta">SPENTO</span>'}<span class="freccia" aria-hidden="true">›</span></div></button>`;
  }).join("")}
    <button class="cta piccola" type="button" data-azione="nuovo-preparato" style="margin-top:8px">+ NUOVO PREPARATO</button></div>`;
}

function statoGiornata(data) {
  const st = S.T.stati[data];
  const c = st?.conta;
  if (!c) return { classe: "spenta", testo: data === S.stato.data ? "DA FARE" : "NON FATTA" };
  if (c.stato === "aperta") {
    return st.righe.length ? { classe: "arancio", testo: c.corretta ? "RIAPERTA" : "IN CORSO" } : { classe: "spenta", testo: "DA FARE" };
  }
  if (!c.inviata) return { classe: "rosso", testo: "NON INVIATA" };
  return { classe: "verde", testo: c.corretta ? "CORRETTA · INVIATA" : "CHIUSA · INVIATA" };
}

function vistaGiornate() {
  const testa = intestazione("Giornate", "Conte chiuse e arrivi degli ultimi giorni");
  const giorni = giorniGiornate();
  if (!S.stato || giorni.some((d) => !S.T.stati[d] || !S.T.arrivi[d])) return testa + (erroreSez() ? "" : attesa());
  return testa + `<div class="elenco">${giorni.map((d) => {
    const st = S.T.stati[d];
    const g = giorno(d);
    const s = statoGiornata(d);
    const prodotti = st.righe.filter((r) => r.prodottoId != null);
    const contati = st.righe.filter((r) => r.rimaste !== null).length;
    const butt = prodotti.reduce((x, r) => x + r.buttate, 0);
    const arr = S.T.arrivi[d];
    const oggi = d === S.stato.data;
    const riaperta = st.conta?.stato === "aperta" && st.righe.length > 0;
    return `<div class="giornata ${s.classe}">
      <div class="g-testa"><div><b>${maiusc(g.sett)} ${g.g} ${esc(g.mese)}</b>${oggi ? '<span class="oggi">OGGI</span>' : ""}</div>
        <span class="stato-g ${s.classe}">${s.testo}</span></div>
      <div class="g-cifre"><span><b>${num(contati)}</b> contati</span><span><b class="${butt ? "rosso" : ""}">${esc(mezzeTesto(butt))}</b> casse buttate</span>
        <span><b>${num(arr.length)}</b> arrivi</span></div>
      ${arr.length
        ? `<div class="g-arrivi">${arr.map((a) => `<div class="linea"><span>${esc(a.nome)} <small>${a.origine === "fuori_ordine" ? "fuori ordine" : "ordine"}</small></span>
            <span class="dx"><b>${esc(mezzeT(a.mezze))}</b>
            <button class="elimina" type="button" data-azione="chiedi-elimina" data-id="${a.id}" data-data="${d}" aria-label="Elimina arrivo ${esc(a.nome)} del ${esc(g.ddmm)}">${CESTINO}</button></span></div>`).join("")}</div>`
        : ""}
      <div class="fila-azioni">
        ${st.conta?.stato === "chiusa" && !st.conta.inviata
          ? `<button class="secondario rosso" type="button" data-azione="riprova-invio" data-data="${d}" aria-label="Riprova l'invio della conta del ${esc(g.ddmm)}">RIPROVA INVIO</button>`
          : ""}
        ${st.conta?.stato === "chiusa"
          ? `<button class="secondario" type="button" data-azione="chiedi-riapri" data-data="${d}" aria-label="Riapri la conta del ${esc(g.ddmm)}">RIAPRI</button>`
          : ""}
        ${riaperta && !oggi
          ? `<button class="secondario" type="button" data-azione="correggi" data-data="${d}" aria-label="Correggi la conta del ${esc(g.ddmm)}">CORREGGI LA CONTA</button>
             <button class="secondario verde" type="button" data-azione="chiedi-richiudi" data-data="${d}" aria-label="Chiudi e invia di nuovo la conta del ${esc(g.ddmm)}" ${inviiPendenti(d) ? "disabled" : ""}>CHIUDI E INVIA</button>`
          : ""}
        ${riaperta && oggi ? '<span class="suggerito">Correggi i numeri nella scheda CONTA, poi chiudi la giornata.</span>' : ""}
      </div></div>`;
  }).join("")}</div>`;
}

function vistaImpostazioni() {
  const testa = intestazione("Impostazioni", "Promemoria serale e fornitore");
  if (!S.T.config) return testa + (erroreSez() ? "" : attesa());
  const c = S.T.config;
  return testa + `<div class="elenco">
    <button class="voce scheda-voce" type="button" data-azione="apri-config" data-id="0" aria-label="Modifica orario del promemoria">
      <div class="riga"><div class="nome"><b>Promemoria della conta</b><i>se alle ${esc(c.promemoria ?? "20:30")} la conta non è chiusa, Jarvis scrive su Telegram</i></div>
      <span class="grande">${esc(c.promemoria ?? "20:30")}</span><span class="freccia" aria-hidden="true">›</span></div></button>
    <button class="voce scheda-voce" type="button" data-azione="apri-config" data-id="1" aria-label="Modifica nome del fornitore">
      <div class="riga"><div class="nome"><b>Fornitore</b><i>${c.fornitore_nome ? esc(c.fornitore_nome) : '<span class="arancio">non impostato</span>'}</i></div>
      <span class="freccia" aria-hidden="true">›</span></div></button>
  </div>`;
}

// ------------------------------------------------------------------ titolare: correzione di una giornata passata

/** Righe della data ancora in coda (non inviate): finché ci sono, «Chiudi e invia» aspetta. */
const inviiPendenti = (data) => leggi().some((o) => o.rotta === "riga" && o.corpo.data === data);

async function apriCorrezione(data) {
  S.T.edit = { data, stato: null };
  disegna();
  scrollTo({ top: 0 });
  await leggiT("correggi", async () => {
    const d = await leggiOk("stato", { query: { data } });
    if (S.T.edit?.data === data) S.T.edit.stato = applicaCoda(d); // le modifiche ancora in coda valgono già
  });
}

function rigaEdit(tipo, id) {
  const campo = tipo === "p" ? "prodottoId" : "preparatoId";
  return S.T.edit.stato.righe.find((r) => r[campo] === id) ?? { rimaste: null, buttate: 0 };
}

function voceCorreggi(tipo, x) {
  const e = S.T.edit;
  const r = rigaEdit(tipo, x.id);
  const prod = tipo === "p";
  const t = (v) => (v === null ? "–" : prod ? mezzeTesto(v) : String(v));
  const ordina = prod ? casseDaOrdinare(x, r.rimaste) : pezziDaProdurre(x, r.rimaste);
  const vuoto = r.rimaste === null;
  const chiave = `${e.data}|${tipo}${x.id}`;
  const sotto = vuoto
    ? `<i>non contato · soglia ${esc(t(x.soglia))}</i>`
    : ordina > 0
    ? `<i class="ordina">soglia ${esc(t(x.soglia))} · ${prod ? `ordina ${casse(ordina)}` : `produci ${ordina}`}</i>`
    : `<i>soglia ${esc(t(x.soglia))} · ok</i>`;
  const passoE = (op, valore, etich, cls = "") =>
    `<div class="passo">
      <button class="tondo${cls}" type="button" data-azione="e-riga" data-op="${op}-meno" data-t="${tipo}" data-id="${x.id}" aria-label="Meno ${etich} ${esc(x.nome)}">−</button>
      <span class="valore${valore === "–" ? " vuoto" : ""}" data-flash="e${op}${tipo}${x.id}">${num(valore)}</span>
      <button class="tondo${cls}" type="button" data-azione="e-riga" data-op="${op}-piu" data-t="${tipo}" data-id="${x.id}" aria-label="Più ${etich} ${esc(x.nome)}">+</button></div>`;
  return `<div class="voce${vuoto ? " da-contare" : ordina > 0 ? " sotto-soglia" : ""}">${inCoda(chiave) ? '<span class="non-inviato">NON INVIATO</span>' : ""}
    <div class="riga"><div class="nome"><b>${esc(x.nome)}</b>${sotto}</div>${passoE("r", t(r.rimaste), "rimaste")}</div>
    <div class="buttate"><span>${prod ? "Casse buttate" : "Buttati"}</span>${passoE("b", prod ? mezzeTesto(r.buttate) : String(r.buttate), "buttate", " rosso")}</div>
  </div>`;
}

function vistaCorreggi() {
  const e = S.T.edit;
  const g = giorno(e.data);
  const testa = `<button class="indietro" type="button" data-azione="correggi-esci">‹ GIORNATE</button>` +
    intestazione(`Correggi ${g.sett} ${g.ddmm}`, "Conta riaperta: ogni tocco parte subito, poi chiudi");
  if (!e.stato) return testa + (erroreSez() ? "" : attesa());
  if (e.stato.conta?.stato !== "aperta") {
    return testa + `<div class="pannello"><p class="vuoto-testo">Questa conta non è riaperta: da Giornate tocca «Riapri» prima di correggere.</p></div>`;
  }
  const pend = inviiPendenti(e.data);
  const off = S.rete === false || !navigator.onLine;
  return testa + `<div class="elenco">${e.stato.prodotti.map((p) => voceCorreggi("p", p)).join("")}${
    e.stato.preparati.length ? `<div class="blocco">PREPARATI</div>${e.stato.preparati.map((p) => voceCorreggi("r", p)).join("")}` : ""
  }
    <button class="cta" type="button" data-azione="chiedi-richiudi" data-data="${e.data}" style="margin-top:12px" ${pend ? "disabled" : ""}>${
    pend
      ? (off ? "IN ATTESA DI RETE" : "INVIO DELLE CORREZIONI…")
      : (giornoConsegna(e.data) ?? "9999") <= S.stato.data
      ? "CHIUDI (SOLO NUMERI)"
      : "CHIUDI E INVIA LA CORRETTA"
  }</button></div>`;
}

function cambiaEdit(tipo, id, op) {
  const e = S.T.edit;
  if (!e?.stato || e.stato.conta?.stato !== "aperta") return;
  const v = { ...rigaEdit(tipo, id) };
  if (op === "r-piu") v.rimaste = v.rimaste === null ? 1 : v.rimaste + 1;
  else if (op === "r-meno") v.rimaste = v.rimaste === null ? 0 : v.rimaste === 0 ? null : v.rimaste - 1;
  else if (op === "b-piu") v.buttate += 1;
  else if (op === "b-meno") v.buttate = Math.max(0, v.buttate - 1);
  const campo = tipo === "p" ? "prodottoId" : "preparatoId";
  const riga = { prodottoId: tipo === "p" ? id : null, preparatoId: tipo === "r" ? id : null, rimaste: v.rimaste, buttate: v.buttate };
  const i = e.stato.righe.findIndex((r) => r[campo] === id);
  if (i >= 0) e.stato.righe[i] = riga;
  else e.stato.righe.push(riga);
  // stessa coda della conta serale: un tocco senza rete parte appena torna
  accoda({
    chiave: `${e.data}|${tipo}${id}`,
    rotta: "riga",
    corpo: { data: e.data, ...(tipo === "p" ? { prodottoId: id } : { preparatoId: id }), rimaste: v.rimaste, buttate: v.buttate },
  });
  S.accesi.add(`e${op[0]}${tipo}${id}`);
  delete S.T.stati[e.data];
  disegna();
  spingi();
}

// ------------------------------------------------------------------ titolare: schede (finestra)

function apriFinestra(html) {
  const f = $("#finestra");
  delete f.dataset.giorno; // non è il riepilogo della chiusura
  f.innerHTML = html;
  if (!f.open) f.showModal();
}

function passo(campo, valore, etichetta, testo) {
  return `<div class="campo-passo"><span class="etichetta-c">${etichetta}</span>
    <div class="passo">
      <button class="tondo" type="button" data-azione="f-meno" data-campo="${campo}" aria-label="Meno ${esc(etichetta)}">−</button>
      <span class="valore" id="v-${campo}">${num(testo(valore))}</span>
      <button class="tondo" type="button" data-azione="f-piu" data-campo="${campo}" aria-label="Più ${esc(etichetta)}">+</button>
    </div></div>`;
}

function interruttoreAttivo(attivo, chi = "i prodotti spenti") {
  return `<label class="levetta"><input type="checkbox" name="attivo"${attivo ? " checked" : ""}><span class="binario"><span class="pomello"></span></span>
    <span>Attivo<small>${chi} non compaiono nella conta</small></span></label>`;
}

function aiutoLivelli() {
  const f = S.T.form;
  const prod = f.tipo === "prodotto";
  const t = (m) => (prod ? mezzeT(m) : `${m} pezzi`);
  return f.pieno > f.soglia
    ? `Sotto ${esc(t(f.soglia))} si ${prod ? "ordina" : "produce"} fino a ${esc(t(f.pieno))}.`
    : '<span class="rosso">Il livello pieno deve superare la soglia.</span>';
}

function schedaProdotto(id, suggerimento = null) {
  const p = id == null ? null : S.T.prodotti.find((x) => x.id === id);
  if (id != null && !p) return;
  S.T.form = { tipo: "prodotto", id: p?.id ?? null, soglia: p?.soglia ?? 2, pieno: p?.pieno ?? 6 };
  const reparti = [...new Set(S.T.prodotti.map((x) => x.reparto))].sort();
  const n = (x) => (x === null || x === undefined ? "" : String(x).replace(".", ","));
  apriFinestra(`<form id="form-prodotto" class="scheda-form" novalidate>
    <h2 tabindex="-1" autofocus>${p ? "SCHEDA PRODOTTO" : "NUOVO PRODOTTO"}</h2>
    <p class="sotto">${p ? esc(p.nome) : "Compare nella conta da stasera."}</p>
    ${suggerimento ? `<div class="pannello arancio"><h3>Jarvis suggerisce</h3><p>${esc(suggerimento)}</p></div>` : ""}
    <label class="campo"><span>Nome</span><input name="nome" type="text" value="${esc(p?.nome ?? "")}" autocomplete="off" required></label>
    <label class="campo"><span>Reparto</span><input name="reparto" type="text" list="reparti" value="${esc(p?.reparto ?? "")}" autocomplete="off" required>
      <datalist id="reparti">${reparti.map((r) => `<option value="${esc(r)}">`).join("")}</datalist></label>
    ${passo("soglia", S.T.form.soglia, "Soglia (casse)", mezzeTesto)}
    ${passo("pieno", S.T.form.pieno, "Livello pieno (casse)", mezzeTesto)}
    <p class="aiuto" id="aiuto-livelli">${aiutoLivelli()}</p>
    <div class="due-campi">
      <label class="campo"><span>Costo a cassa €</span><input name="costo" type="text" inputmode="decimal" placeholder="es. 12,50" value="${esc(n(p?.costoCassa))}" autocomplete="off"></label>
      <label class="campo"><span>Peso cassa kg</span><input name="kg" type="text" inputmode="decimal" placeholder="a passi di 0,5" value="${esc(n(p?.kgCassa))}" autocomplete="off"></label>
    </div>
    ${interruttoreAttivo(p ? p.attivo : true)}
    <p class="errore-campo" id="errore-form" role="alert" hidden></p>
    <div class="fila"><button class="secondario" type="button" data-azione="annulla">ANNULLA</button>
      <button class="cta piccola" type="submit">SALVA</button></div>
  </form>`);
}

function righeIngredienti() {
  const f = S.T.form;
  const nome = (id) => S.T.prodotti.find((p) => p.id === id)?.nome ?? "?";
  const liberi = S.T.prodotti.filter((p) => p.attivo && !f.ingredienti.some((i) => i.prodottoId === p.id));
  return f.ingredienti.map((i, k) => `<div class="ingr-riga"><span>${esc(nome(i.prodottoId))}</span>
      <input type="text" inputmode="decimal" data-ingr="${k}" value="${esc(i.kg)}" aria-label="Chili di ${esc(nome(i.prodottoId))}"><small>kg</small>
      <button class="elimina" type="button" data-azione="ingr-togli" data-n="${k}" aria-label="Togli ${esc(nome(i.prodottoId))}">${CESTINO}</button></div>`).join("") +
    (liberi.length
      ? `<select class="selettore piccolo" data-azione="ingr-aggiungi" aria-label="Aggiungi ingrediente"><option value="">+ Aggiungi ingrediente…</option>
          ${liberi.map((p) => `<option value="${p.id}">${esc(p.nome)}</option>`).join("")}</select>`
      : "");
}

function schedaPreparato(id) {
  const p = id == null ? null : S.T.preparati.find((x) => x.id === id);
  if (id != null && !p) return;
  S.T.form = {
    tipo: "preparato",
    id: p?.id ?? null,
    soglia: p?.soglia ?? 3,
    pieno: p?.pieno ?? 8,
    unita: p?.unita ?? "busta",
    ingredienti: S.T.ricette.filter((r) => r.preparatoId === p?.id)
      .map((r) => ({ prodottoId: r.prodottoId, kg: kgTesto(r.grammi / 1000).replace(/,?0+$/, "") || "0" })),
  };
  apriFinestra(`<form id="form-preparato" class="scheda-form" novalidate>
    <h2 tabindex="-1" autofocus>${p ? "SCHEDA PREPARATO" : "NUOVO PREPARATO"}</h2>
    <p class="sotto">${p ? esc(p.nome) : "Compare nel laboratorio e nella conta."}</p>
    <label class="campo"><span>Nome</span><input name="nome" type="text" value="${esc(p?.nome ?? "")}" autocomplete="off" required></label>
    <div class="campo"><span>Confezione</span><div class="interruttore largo" role="group" aria-label="Confezione">
      ${["busta", "vaschetta"].map((u) => `<button type="button" data-azione="f-unita" data-o="${u}" aria-pressed="${S.T.form.unita === u}">${u.toUpperCase()}</button>`).join("")}
    </div></div>
    ${passo("soglia", S.T.form.soglia, "Soglia (pezzi)", String)}
    ${passo("pieno", S.T.form.pieno, "Livello pieno (pezzi)", String)}
    <p class="aiuto" id="aiuto-livelli">${aiutoLivelli()}</p>
    <div class="campo"><span>Ingredienti abituali</span><div id="ingredienti">${righeIngredienti()}</div></div>
    ${interruttoreAttivo(p ? p.attivo : true, "i preparati spenti")}
    <p class="errore-campo" id="errore-form" role="alert" hidden></p>
    <div class="fila"><button class="secondario" type="button" data-azione="annulla">ANNULLA</button>
      <button class="cta piccola" type="submit">SALVA</button></div>
  </form>`);
}

function schedaConfig(n) {
  const c = S.T.config;
  S.T.form = { tipo: "config", chiave: n === 0 ? "promemoria" : "fornitore_nome" };
  apriFinestra(`<form id="form-config" class="scheda-form" novalidate>
    <h2 tabindex="-1" autofocus>${n === 0 ? "PROMEMORIA" : "FORNITORE"}</h2>
    <p class="sotto">${n === 0 ? "Ora del messaggio se la conta non è ancora chiusa." : "Il nome compare nei testi dell'ordine."}</p>
    ${n === 0
      ? `<label class="campo"><span>Ora</span><input name="valore" type="time" value="${esc(c.promemoria ?? "20:30")}" required></label>`
      : `<label class="campo"><span>Nome del fornitore</span><input name="valore" type="text" value="${esc(c.fornitore_nome ?? "")}" autocomplete="off"></label>`}
    <p class="errore-campo" id="errore-form" role="alert" hidden></p>
    <div class="fila"><button class="secondario" type="button" data-azione="annulla">ANNULLA</button>
      <button class="cta piccola" type="submit">SALVA</button></div>
  </form>`);
}

function chiediConferma(tipo, data, id) {
  const g = giorno(data);
  let titolo, testo, bottone, rosso = false;
  if (tipo === "elimina") {
    const a = S.T.arrivi[data]?.find((x) => x.id === id);
    if (!a) return;
    titolo = "ELIMINARE L'ARRIVO?";
    testo = `${a.nome}, ${mezzeT(a.mezze)} (${a.origine === "fuori_ordine" ? "fuori ordine" : "ordine"}) del ${g.sett} ${g.ddmm}. ` +
      "Acquistato e venduto del quadro si ricalcolano. Non si può annullare.";
    bottone = "ELIMINA";
    rosso = true;
  } else if (tipo === "riapri") {
    titolo = "RIAPRIRE LA CONTA?";
    testo = `Conta di ${g.sett} ${g.ddmm}. Si possono correggere i numeri; alla nuova chiusura la lista parte come «CORRETTA».`;
    bottone = "RIAPRI";
  } else {
    const c = giornoConsegna(data);
    if (c !== null && c <= S.stato.data) {
      // il server non manda l'ordine (consegna passata): lo si dice prima, non dopo
      titolo = "CHIUDERE LA CONTA?";
      testo = `Conta di ${g.sett} ${g.ddmm}. La consegna di ${giorno(c).sett} ${ddmm(c)} è già passata: ` +
        "si aggiornano solo i numeri, nessun ordine parte.";
      bottone = "CHIUDI (SOLO NUMERI)";
    } else {
      titolo = "CHIUDERE E INVIARE?";
      testo = `Conta di ${g.sett} ${g.ddmm}: si ricalcola l'ordine e parte su Telegram.`;
      bottone = "CHIUDI E INVIA";
    }
  }
  S.T.form = { tipo: "conferma", azione: tipo, data, id };
  apriFinestra(`<h2 class="${rosso ? "rosso" : ""}">${titolo}</h2><p class="conferma-testo">${esc(testo)}</p>
    <p class="errore-campo" id="errore-form" role="alert" hidden></p>
    <div class="fila"><button class="secondario" type="button" data-azione="annulla">ANNULLA</button>
      <button class="${rosso ? "secondario rosso pieno" : "cta piccola"}" type="button" data-azione="conferma-ok">${bottone}</button></div>`);
}

function erroreForm(testo) {
  const el = $("#errore-form");
  if (!el) return avviso(testo, "errore");
  el.innerHTML = Array.isArray(testo) ? testo.map(esc).join("<br>") : esc(testo);
  el.hidden = false;
}

/** Scrittura del titolare: dritta al server, errore nella scheda. true se riuscita. */
async function scriviT(rotta, corpo) {
  let r;
  try {
    r = await chiama(rotta, { metodo: "POST", corpo });
  } catch {
    erroreForm("Nessuna rete: niente è stato salvato. Riprova appena c'è campo.");
    return null;
  }
  if (!r.ok) {
    erroreForm(r.dati?.errore ?? `Errore ${r.stato}`);
    return null;
  }
  return r.dati ?? {};
}

/** Avviso dopo una /chiudi del titolare da Giornate (anche «Riprova invio»). */
function esitoChiusura(r) {
  if (!r.inviata && r.inCorso) avviso("Un altro invio è in corso: ricontrolla tra un minuto.", "attenzione");
  else if (!r.inviata) avviso("Giornata chiusa, ma il messaggio non è partito: «Riprova invio» in Giornate.", "errore");
  else if (r.ordineMaiPartito) {
    avviso("L'ordine non è mai partito e la consegna è passata: verifica con il fornitore. Numeri inviati su Telegram.", "attenzione");
  } else if (r.soloNumeri) avviso("Numeri aggiornati su Telegram. Nessun ordine: la consegna è già passata.");
  else if (r.inRitardo) avviso("Ordine inviato in ritardo su Telegram: inoltralo subito al fornitore.", "attenzione");
  else avviso("Lista corretta inviata su Telegram.");
}

/** Conta chiusa ma non inviata: si richiama /chiudi, il server manda solo ciò che manca. */
async function riprovaInvio(data, bottone) {
  bottone.disabled = true;
  const r = await scriviT("chiudi", { data });
  bottone.disabled = false;
  if (!r) return;
  esitoChiusura(r);
  invalidaT(data);
  if (data === S.stato.data) await caricaStato();
  await caricaGiornate();
}

async function eseguiConferma(bottone) {
  const f = S.T.form;
  if (!f || f.tipo !== "conferma") return;
  bottone.disabled = true;
  let ok;
  if (f.azione === "elimina") ok = await scriviT("arrivo/elimina", { id: f.id });
  else if (f.azione === "riapri") ok = await scriviT("riapri", { data: f.data });
  else ok = await scriviT("chiudi", { data: f.data });
  bottone.disabled = false;
  if (!ok) return;
  $("#finestra").close();
  S.T.form = null;
  invalidaT(f.data);
  delete S.T.arrivi[f.data];
  if (f.azione === "elimina") {
    avviso("Arrivo eliminato. Il quadro è stato ricalcolato.");
    if (S.arrivi?.data === f.data) {
      S.arrivi.arrivi = S.arrivi.arrivi.filter((a) => a.id !== f.id);
      salva("mag-arrivi", S.arrivi);
    }
  } else if (f.azione === "riapri") {
    avviso(`Conta del ${giorno(f.data).ddmm} riaperta.`);
  } else {
    esitoChiusura(ok);
  }
  if (f.azione === "richiudi" && S.T.edit?.data === f.data) S.T.edit = null;
  if (f.data === S.stato.data) await Promise.all([caricaStato(), caricaArrivi()]);
  await caricaGiornate();
}

/** Stato del modulo aperto letto dalla pagina (i campi di testo restano dove li ha lasciati il titolare). */
function leggiIngredienti() {
  for (const el of document.querySelectorAll("#ingredienti input[data-ingr]")) {
    S.T.form.ingredienti[Number(el.dataset.ingr)].kg = el.value;
  }
}

async function inviaScheda(form) {
  const f = S.T.form;
  if (!f) return;
  const v = (n) => form.elements[n]?.value ?? "";
  const bottone = form.querySelector('[type="submit"]');
  let rotta, corpo, nome;
  if (f.tipo === "prodotto") {
    const x = validaProdotto({ id: f.id, nome: v("nome"), reparto: v("reparto"), soglia: f.soglia, pieno: f.pieno,
      costo: v("costo"), kg: v("kg"), attivo: form.elements.attivo.checked });
    if (x.errori.length) return erroreForm(x.errori);
    [rotta, corpo, nome] = ["prodotti", x.corpo, x.corpo.nome];
  } else if (f.tipo === "preparato") {
    leggiIngredienti();
    const nomeP = (id) => S.T.prodotti.find((p) => p.id === id)?.nome ?? "?";
    const x = validaPreparato({ id: f.id, nome: v("nome"), unita: f.unita, soglia: f.soglia, pieno: f.pieno,
      attivo: form.elements.attivo.checked, ingredienti: f.ingredienti.map((i) => ({ ...i, nome: nomeP(i.prodottoId) })) });
    if (x.errori.length) return erroreForm(x.errori);
    [rotta, corpo, nome] = ["preparati", x.corpo, x.corpo.nome];
  } else if (f.tipo === "config") {
    const valore = v("valore").trim();
    if (f.chiave === "promemoria" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(valore)) return erroreForm("Ora non valida (HH:MM).");
    if (f.chiave === "promemoria" && (valore < "17:00" || valore > "22:30")) {
      return erroreForm("Orario promemoria tra 17:00 e 22:30.");
    }
    [rotta, corpo, nome] = ["config", { chiave: f.chiave, valore: valore === "" ? null : valore }, "Impostazione"];
  } else return;
  bottone.disabled = true;
  const ok = await scriviT(rotta, corpo);
  bottone.disabled = false;
  if (!ok) return;
  $("#finestra").close();
  S.T.form = null;
  avviso(`${nome}: salvato.`);
  if (f.tipo === "config") return void caricaConfig();
  invalidaT();
  S.T.prodotti = null;
  S.T.preparati = null;
  await Promise.all([caricaAnagrafiche(), caricaStato()]); // soglie e nomi cambiano anche la conta di stasera
}

/** Passi dei campi soglia e pieno: mezze casse per i prodotti, pezzi per i preparati (passo 1 in entrambi i casi). */
function passoCampo(campo, verso) {
  const f = S.T.form;
  if (!f) return;
  f[campo] = Math.max(0, f[campo] + verso);
  const prod = f.tipo === "prodotto";
  const el = $(`#v-${campo}`);
  if (el) {
    el.textContent = prod ? mezzeTesto(f[campo]) : String(f[campo]);
    el.classList.remove("acceso");
    void el.offsetWidth;
    el.classList.add("acceso");
  }
  $("#aiuto-livelli").innerHTML = aiutoLivelli();
}

// ------------------------------------------------------------------ tocchi

function cambiaRiga(tipo, id, azione) {
  if (chiusa()) return;
  const v = { ...rigaDi(tipo, id) };
  if (azione === "zero" && v.rimaste !== null) return; // già contato: il tocco sul numero non cambia nulla
  if (azione === "piu") v.rimaste = v.rimaste === null ? 1 : v.rimaste + 1;
  else if (azione === "meno") v.rimaste = v.rimaste === null ? 0 : v.rimaste === 0 ? null : v.rimaste - 1;
  else if (azione === "zero") v.rimaste = v.rimaste === null ? 0 : v.rimaste;
  else if (azione === "butt-piu") v.buttate += 1;
  else if (azione === "butt-meno") v.buttate = Math.max(0, v.buttate - 1);
  impostaRiga(tipo, id, v);
  accoda({
    chiave: chiaveRiga(tipo, id),
    rotta: "riga",
    corpo: {
      data: S.stato.data,
      ...(tipo === "p" ? { prodottoId: id } : { preparatoId: id }),
      rimaste: v.rimaste,
      buttate: v.buttate,
    },
  });
  S.accesi.add(azione.startsWith("butt") ? `b${tipo}${id}` : `${tipo}${id}`);
  disegna();
  spingi();
}

const CREANO_OPERAZIONI = new Set([
  "piu", "meno", "zero", "butt-piu", "butt-meno", "arr-conferma", "arr-tutto", "fuori-aggiungi", "lab-salva",
  "conferma-chiudi", "fatt-conferma", "fatt-leggi", "fatt-leggi-ok",
]);

/** Il giorno del telefono è cambiato dall'ultima lettura di /stato: la data della conta va riletta. */
const giornoCambiato = () => !!S.stato && (S.stato._letto ?? S.stato.data) !== oggiRoma();

/** Nuovo giorno senza risposta del server: conta vuota spostata degli stessi giorni passati sul telefono. */
function spostaAOggi() {
  const oggi = oggiRoma();
  const data = spostaData(S.stato.data, giorniTra(S.stato._letto ?? S.stato.data, oggi));
  S.stato = applicaCoda({
    ...S.stato, data, domenica: giornoConsegna(data) === null, conta: null, righe: [], ordine: null, _letto: oggi,
  });
  S.chiusura = null;
  S.arriviMod = {};
  salva("mag-arrivi-mod", {});
  salva("mag-stato", S.stato);
  controllaFattura();
}

function rinnovaGiorno() {
  const f = $("#finestra");
  if (f.open) f.close(); // il riepilogo aperto è del giorno prima
  f.innerHTML = "";
  delete f.dataset.giorno;
  spostaAOggi();
  avviso("È cominciato un nuovo giorno: la conta riparte da oggi.", "attenzione");
  disegna();
  caricaStato();
  caricaArrivi();
}

let ultimoTocco = { k: "", t: 0 };
/** Le azioni che creano un'operazione nuova (arrivo, lavorazione) ignorano il doppio tocco. */
function doppio(k) {
  const ora = Date.now();
  const si = ultimoTocco.k === k && ora - ultimoTocco.t < 900;
  ultimoTocco = { k, t: ora };
  return si;
}

document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-azione]");
  if (!b || b.disabled || b.tagName === "SELECT") return;
  const az = b.dataset.azione;
  const id = Number(b.dataset.id);
  if (CREANO_OPERAZIONI.has(az) && giornoCambiato()) return rinnovaGiorno();
  switch (az) {
    case "scheda":
      S.tab = b.dataset.id;
      salva("mag-tab", S.tab);
      S.anelloPrec = null;
      if (S.tab === "arrivi") caricaArrivi();
      S.T.anima = true;
      caricaSezione();
      disegna();
      scrollTo({ top: 0 });
      return;
    // ---------------------------------------------------------- titolare
    case "periodo":
      S.T.periodo = id === 30 ? 30 : 7;
      S.T.anima = true;
      caricaQuadro();
      return disegna();
    case "sez":
      S.T.edit = null;
      S.sez = b.dataset.id;
      salva("mag-sez", S.sez);
      caricaSezione();
      disegna();
      return scrollTo({ top: 0 });
    case "t-ricarica":
      delete S.T.errori[chiaveSezione()];
      invalidaT();
      if (S.tab === "quadro") return void caricaQuadro(true);
      if (S.sez === "giornate") return void caricaGiornate(true);
      return void caricaSezione();
    case "sugg-cambia":
      if (S.T.prodotti) schedaProdotto(id, b.dataset.testo);
      return;
    case "sugg-ignora":
      S.ignorati = Object.fromEntries(Object.entries(S.ignorati).filter(([, t]) => t > Date.now()));
      S.ignorati[b.dataset.chiave] = Date.now() + IGNORA_MS;
      salva("mag-ignora", S.ignorati);
      avviso("Suggerimento nascosto per 7 giorni.");
      return disegna();
    case "apri-prodotto":
      return schedaProdotto(id);
    case "nuovo-prodotto":
      return schedaProdotto(null);
    case "apri-preparato":
      return schedaPreparato(id);
    case "nuovo-preparato":
      return schedaPreparato(null);
    case "apri-config":
      return schedaConfig(id);
    case "chiedi-elimina":
      return chiediConferma("elimina", b.dataset.data, id);
    case "chiedi-riapri":
      return chiediConferma("riapri", b.dataset.data);
    case "chiedi-richiudi":
      if (inviiPendenti(b.dataset.data)) return;
      return chiediConferma("richiudi", b.dataset.data);
    case "correggi":
      return void apriCorrezione(b.dataset.data);
    case "riprova-invio":
      if (doppio(`riprova-invio|${b.dataset.data}`)) return;
      return void riprovaInvio(b.dataset.data, b);
    case "correggi-esci":
      S.T.edit = null;
      disegna();
      return void caricaGiornate();
    case "e-riga":
      return cambiaEdit(b.dataset.t, id, b.dataset.op);
    case "conferma-ok":
      if (doppio(`conferma|${S.T.form?.azione}|${S.T.form?.data}|${S.T.form?.id}`)) return;
      return void eseguiConferma(b);
    case "f-meno":
    case "f-piu":
      return passoCampo(b.dataset.campo, az === "f-piu" ? 1 : -1);
    case "f-unita":
      S.T.form.unita = b.dataset.o;
      for (const x of document.querySelectorAll('[data-azione="f-unita"]')) x.setAttribute("aria-pressed", String(x === b));
      return;
    case "ingr-togli":
      leggiIngredienti();
      S.T.form.ingredienti.splice(Number(b.dataset.n), 1);
      $("#ingredienti").innerHTML = righeIngredienti();
      return;
    case "piu":
    case "meno":
    case "zero":
    case "butt-piu":
    case "butt-meno":
      return cambiaRiga(b.dataset.t, id, az);
    case "cassetto": {
      const k = b.dataset.chiave;
      if (S.aperte.has(k)) S.aperte.delete(k);
      else S.aperte.add(k);
      return disegna();
    }
    case "ricarica":
      return void caricaStato();
    case "scartate-ok":
      S.scartate = [];
      salva("mag-scartate", []);
      return disegna();
    case "annulla":
      S.T.form = null;
      F.domanda = null;
      F.scelta = null;
      return $("#finestra").close();
    case "conferma-chiudi": {
      const f = $("#finestra");
      if (!f.open || f.dataset.giorno !== S.stato.data) return; // riepilogo chiuso o di un altro giorno
      f.close();
      return void chiudiGiornata();
    }
    case "riprova":
      if (doppio("riprova")) return;
      S.attesaDal = null;
      return void chiudiGiornata();
    case "arr-piu":
    case "arr-meno": {
      const p = S.arrivi.proposta.find((x) => x.prodottoId === id);
      const m = (S.arriviMod[id] ?? p.mezze) + (az === "arr-piu" ? 1 : -1);
      S.arriviMod[id] = Math.max(0, m);
      salva("mag-arrivi-mod", S.arriviMod);
      S.accesi.add(`a${id}`);
      return disegna();
    }
    case "arr-conferma": {
      if (doppio(`arr${id}`)) return;
      const p = S.arrivi.proposta.find((x) => x.prodottoId === id);
      const m = S.arriviMod[id] ?? p.mezze;
      if (m < 1) return;
      registraArrivo(id, m, "ordine", idOpProposta(id));
      disegna();
      return void spingi();
    }
    case "arr-tutto": {
      if (doppio("arr-tutto")) return;
      const tutti = [...S.arrivi.arrivi, ...arriviPendenti()];
      for (const p of S.arrivi.proposta) {
        if (tutti.some((x) => x.prodottoId === p.prodottoId && x.origine === "ordine")) continue;
        const m = S.arriviMod[p.prodottoId] ?? p.mezze;
        if (m >= 1) registraArrivo(p.prodottoId, m, "ordine", idOpProposta(p.prodottoId));
      }
      disegna();
      return void spingi();
    }
    case "fuori-piu":
    case "fuori-meno":
      S.fuori.mezze = Math.max(1, S.fuori.mezze + (az === "fuori-piu" ? 1 : -1));
      S.accesi.add("fuori");
      return disegna();
    case "fuori-aggiungi": {
      if (doppio("fuori")) return;
      const pid = S.fuori.prodottoId ?? [...catalogo()]
        .sort((x, y) => (y.attivo - x.attivo) || x.nome.localeCompare(y.nome, "it"))[0]?.id;
      if (pid == null) return avviso("Nessun prodotto in anagrafica: avvisa Raffaele.", "errore");
      registraArrivo(pid, S.fuori.mezze, "fuori_ordine");
      S.fuori = { prodottoId: pid, mezze: 2 };
      disegna();
      return void spingi();
    }
    case "fatt-foto":
    case "fatt-pagina":
    case "fatt-rifai":
    case "fatt-leggi":
    case "fatt-riprova-lettura":
    case "fatt-leggi-ok":
    case "fatt-togli-pagina":
    case "fatt-mano":
    case "fatt-scegli":
    case "fatt-sel":
    case "fatt-salta":
    case "fatt-ripristina":
    case "fatt-tieni-nuovo":
    case "fatt-casse":
    case "fatt-piu":
    case "fatt-meno":
    case "fatt-d-piu":
    case "fatt-d-meno":
    case "fatt-d-ok":
    case "fatt-d-salta":
    case "fatt-conferma":
    case "fatt-scarta":
    case "fatt-scarta-ok":
    case "fatt-chiudi":
    case "fatt-spento":
      return toccoFattura(az, b);
    case "prep":
      if (S.lab.sel !== id) scegliPreparato(id);
      return disegna();
    case "ing-orig":
      S.lab.ingr[Number(b.dataset.n)].origine = b.dataset.o;
      salvaLab();
      return disegna();
    case "ing-piu":
    case "ing-meno": {
      const i = S.lab.ingr[Number(b.dataset.n)];
      i.kg = Math.max(0, Math.round((i.kg + (az === "ing-piu" ? 0.25 : -0.25)) * 4) / 4);
      S.accesi.add(`i${b.dataset.n}`);
      salvaLab();
      return disegna();
    }
    case "pz-piu":
    case "pz-meno":
      S.lab.pezzi = Math.max(0, S.lab.pezzi + (az === "pz-piu" ? 1 : -1));
      S.accesi.add("pezzi");
      salvaLab();
      return disegna();
    case "lab-salva":
      if (doppio("lab")) return;
      salvaLavorazione();
      disegna();
      return void spingi();
  }
});

document.addEventListener("change", (e) => {
  const s = e.target.closest("select[data-azione]");
  if (!s) return;
  if (s.dataset.azione === "fuori-prodotto") S.fuori.prodottoId = Number(s.value);
  if (s.dataset.azione === "ingr-aggiungi" && s.value && S.T.form?.ingredienti) {
    leggiIngredienti();
    S.T.form.ingredienti.push({ prodottoId: Number(s.value), kg: "0,5" });
    $("#ingredienti").innerHTML = righeIngredienti();
    return;
  }
  if (s.dataset.azione === "ing-aggiungi" && s.value) {
    S.lab.ingr.push({ prodottoId: Number(s.value), kg: 0.5, origine: "magazzino" });
    salvaLab();
    disegna();
  }
});

$("#cta").addEventListener("click", () => {
  if (giornoCambiato()) return rinnovaGiorno();
  if (leggi().length === 0 && !chiusa()) apriRiepilogo();
});

/** Telefono installato come app (Home di iOS o Android): lì il link #k= non arriva da solo. */
function installata() {
  return navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
}

document.addEventListener("submit", (e) => {
  if (["form-prodotto", "form-preparato", "form-config"].includes(e.target.id)) {
    e.preventDefault();
    return void inviaScheda(e.target);
  }
  if (e.target.id !== "form-chiave") return;
  e.preventDefault();
  const k = estraiChiave($("#campo-chiave").value);
  if (!k) {
    $("#errore-chiave").hidden = false;
    return;
  }
  // passa dal frammento: leggiChiave() lo salva in «mag-k» e lo toglie dall'indirizzo
  location.replace(`${location.pathname}${location.search}#k=${encodeURIComponent(k)}`);
  location.reload();
});

// ------------------------------------------------------------------ avvio

addEventListener("online", () => {
  S.rete = null;
  rete();
  spingi();
  caricaStato();
});
addEventListener("offline", () => rete());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && CHIAVE) {
    spingi();
    caricaStato();
  }
});
setInterval(() => {
  if (!CHIAVE) return;
  if (giornoCambiato()) rinnovaGiorno();
  if (leggi().length > 0) spingi();
}, 10000);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}

// avvio senza rete il giorno dopo: si riparte da una conta vuota di oggi, mai dalle righe di ieri
if (S.stato && giornoCambiato()) spostaAOggi();
controllaFattura();
if (S.stato) {
  S.stato = applicaCoda(S.stato);
  const c = carica("mag-chiusura", null);
  if (chiusa() && c?.data === S.stato.data && c.ruolo === S.stato.ruolo) S.chiusura = { ...c, invio: false };
}
disegna();
if (CHIAVE) {
  caricaStato().then(() => {
    spingi();
    caricaArrivi();
    caricaSezione();
  });
}
