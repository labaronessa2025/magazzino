// Coda offline del magazzino: ogni tocco diventa un'operazione salvata in localStorage («mag-coda»),
// inviata in ordine FIFO appena c'è rete. Un'operazione con la stessa `chiave` sostituisce quella in attesa
// (stesso posto nella fila): conta solo l'ultimo valore. Nessun DOM: la importano la pagina e i test Deno.

const CHIAVE = "mag-coda";

/**
 * @typedef {{ chiave: string, rotta: string, corpo: any, id?: string, creata?: number }} Operazione
 */

/** @returns {Operazione[]} */
export function leggi() {
  try {
    const c = JSON.parse(globalThis.localStorage.getItem(CHIAVE) ?? "[]");
    return Array.isArray(c) ? c : [];
  } catch {
    return [];
  }
}

/** @param {Operazione[]} c */
function scrivi(c) {
  globalThis.localStorage.setItem(CHIAVE, JSON.stringify(c));
}

/**
 * Mette in coda un'operazione; con la stessa chiave sostituisce quella in attesa.
 * @param {Operazione} op
 * @returns {Operazione} l'operazione salvata (con id interno)
 */
export function accoda(op) {
  const nuova = { ...op, id: crypto.randomUUID(), creata: Date.now() };
  const c = leggi();
  const i = c.findIndex((x) => x.chiave === op.chiave);
  if (i >= 0) c[i] = nuova;
  else c.push(nuova);
  scrivi(c);
  return nuova;
}

/** @param {string} chiave */
export function inAttesa(chiave) {
  return leggi().some((x) => x.chiave === chiave);
}

/** @type {Promise<number> | null} */
let inCorso = null;

/**
 * Invia le operazioni in ordine finché `inviaFn` riesce; al primo errore si ferma.
 * Un'operazione inviata si toglie per identità: se nel frattempo è arrivato un valore nuovo
 * con la stessa chiave, quello resta in coda. Una sola esecuzione alla volta.
 * @param {(op: Operazione) => Promise<unknown>} inviaFn
 * @returns {Promise<number>} operazioni rimaste
 */
export function svuota(inviaFn) {
  if (inCorso) return inCorso;
  const giro = (async () => {
    for (;;) {
      const testa = leggi()[0];
      if (!testa) return 0;
      try {
        await inviaFn(testa);
      } catch {
        return leggi().length;
      }
      scrivi(leggi().filter((x) => x.id !== testa.id));
    }
  })();
  // il blocco si toglie solo a giro finito (non dentro l'async: a coda vuota finirebbe prima dell'assegnazione)
  const p = giro.finally(() => {
    if (inCorso === p) inCorso = null;
  });
  inCorso = p;
  return p;
}
