// Ce que chaque connexion d'OmniRoute sert vraiment.
//
// La liste qu'une connexion publie ne dit pas ce que le compte peut appeler :
// sur une clé NVIDIA gratuite, 85 modèles publiés, 13 qui répondent, une
// soixantaine en 404 « Function … not found for account ». La seule source
// juste est l'essai : une requête d'un jeton par modèle, gardée sur disque et
// refaite de temps en temps (Locaryn/Locaryn#92).
//
// N'est essayé que ce qui ne coûte rien : les fournisseurs entièrement
// gratuits (TOUT_GRATUIT), et les connexions qu'OmniRoute limite déjà aux
// modèles gratuits. Une connexion payante garde sa liste telle quelle.
//
// Un essai ne juge le modèle que si la réponse parle du modèle. Une limite de
// débit, un délai, une panne ou une clé refusée ne disent rien de lui : les
// noter comme des échecs vidait la liste d'une clé pourtant bonne.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adresse, gestion, jetonLocal } from "./jeton.mjs";

/** Les fournisseurs dont tout le catalogue est gratuit avec une clé de développeur. */
const TOUT_GRATUIT = new Set(["nvidia"]);

/** Ce qui n'est pas un modèle de conversation : ni essayé, ni proposé au chat. */
const SPECIALISES = /(embed|rerank|reward|safety|guard|parse|nvclip|calibration|detector|retriever|deplot|kosmos)/i;

const MINUTE = 60_000;
const HEURE = 60 * MINUTE;
/** Combien de temps un résultat vaut, selon ce qu'il dit. */
const VALIDITE = { ok: 24 * HEURE, absent: 7 * 24 * HEURE, cle: 10 * MINUTE, indecis: 5 * MINUTE };
/** NVIDIA tolère 40 requêtes par minute : les essais en prennent la moitié au
 *  plus, le reste est à la conversation. */
const ESPACEMENT_MS = 3_000;
const EN_PARALLELE = 3;
const DELAI_ESSAI_MS = 60_000;
/** Une limite atteinte arrête tout le monde ce temps-là : OmniRoute refait
 *  lui-même la requête refusée (jusqu'à douze fois), insister vide le quota. */
const PAUSE_LIMITE_MS = 65_000;
/** Après ce nombre de pauses, les essais reprennent plus tard. */
const PAUSES_MAX = 3;
/** « Plus tard » : la liste est relue toutes les quelques secondes, et relançait
 *  aussitôt les essais qu'une limite venait d'arrêter. */
const REPOS_LIMITE_MS = 10 * MINUTE;
/** Autant de refus de clé d'affilée, sans un succès : la clé est en cause. */
const REFUS_DE_CLE = 3;
/** Délais ou pannes répétés : le modèle est inutilisable en pratique. */
const ESSAIS_VAINS_MAX = 3;

/** Le dossier où le morph garde ses notes, à côté de la passerelle. */
function dossierNotes(passerelle) {
  const d = path.join(passerelle, "locaryn");
  mkdirSync(d, { recursive: true });
  return d;
}

const fichierSondes = (passerelle) => path.join(dossierNotes(passerelle), "sondes.json");
const fichierVerrou = (passerelle) => path.join(dossierNotes(passerelle), "sondes.verrou");
const fichierSyncs = (passerelle) => path.join(dossierNotes(passerelle), "synchronisations.json");
const fichierRepos = (passerelle) => path.join(dossierNotes(passerelle), "repos.json");

/** Une synchronisation par jour suffit : OmniRoute ne publie pas la date de la sienne. */
const SYNCHRO_VALABLE_MS = 24 * 60 * 60_000;

function lireJson(fichier, quoi) {
  try {
    return JSON.parse(readFileSync(fichier, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") console.error(`${quoi} illisible, repris de zéro : ${e.message}`);
    return {};
  }
}

function ecrireJson(fichier, valeur) {
  const provisoire = `${fichier}.${process.pid}.tmp`;
  writeFileSync(provisoire, JSON.stringify(valeur));
  renameSync(provisoire, fichier);
}

/** Les résultats gardés, par modèle : `{ verdict, statut, ms, a, vains, cle }`. */
export const lireSondes = (passerelle) => lireJson(fichierSondes(passerelle), "essais");
const ecrireSondes = (passerelle, sondes) => ecrireJson(fichierSondes(passerelle), sondes);

/** Le catalogue de cette connexion est-il à ouvrir ou à resynchroniser ? */
export function synchroAFaire(passerelle, connexion, maintenant = Date.now()) {
  if (TOUT_GRATUIT.has(connexion.provider) && connexion.providerSpecificData?.importFreeModelsOnly === true) {
    return true;
  }
  const faite = lireJson(fichierSyncs(passerelle), "synchronisations")[connexion.id] ?? 0;
  return maintenant - faite > SYNCHRO_VALABLE_MS;
}

function noterSynchro(passerelle, connexion) {
  const syncs = lireJson(fichierSyncs(passerelle), "synchronisations");
  syncs[connexion.id] = Date.now();
  ecrireJson(fichierSyncs(passerelle), syncs);
}

/** Les essais de ce fournisseur attendent-ils que sa limite retombe ? Une clé
 *  remplacée (autre empreinte) n'attend pas. */
export function auRepos(passerelle, provider, cle, maintenant = Date.now()) {
  const repos = lireJson(fichierRepos(passerelle), "repos des essais")[provider];
  return Boolean(repos) && repos.cle === cle && maintenant < repos.jusqua;
}

export function mettreAuRepos(passerelle, provider, cle, maintenant = Date.now()) {
  const repos = lireJson(fichierRepos(passerelle), "repos des essais");
  repos[provider] = { cle, jusqua: maintenant + REPOS_LIMITE_MS };
  ecrireJson(fichierRepos(passerelle), repos);
}

/** Une connexion dont les modèles peuvent être essayés sans frais. */
export function essayable(connexion) {
  return (
    TOUT_GRATUIT.has(connexion.provider) ||
    connexion.providerSpecificData?.importFreeModelsOnly === true
  );
}

/** Une connexion dont tous les modèles listés sont gratuits. */
export const gratuite = essayable;

export const specialise = (id) => SPECIALISES.test(id);

/** Ce qu'une réponse dit du modèle : `ok`, `absent`, `cle` (la clé est
 *  refusée), `limite` (trop de requêtes) ou `indecis` (délai, panne). */
export function classer(statut, corps = "") {
  if (statut >= 200 && statut < 300) return "ok";
  if (statut === 429) return "limite";
  if (/not found for account|model.?not.?found|does not exist|no such model/i.test(corps)) return "absent";
  if (statut === 401 || statut === 403) return "cle";
  if ([400, 404, 405, 410, 422].includes(statut)) return "absent";
  return "indecis";
}

/** Le résultat est-il encore valable ? */
export function frais(resultat, maintenant = Date.now()) {
  // Écarté après plusieurs essais vains, un modèle n'est revu qu'une fois par jour.
  const duree = VALIDITE[resultat?.verdict === "indecis" && ecarte(resultat) ? "ok" : resultat?.verdict];
  return Boolean(duree && resultat.a) && maintenant - resultat.a < duree;
}

/** Le modèle est-il à écarter de la liste ? Dans le doute, il reste. */
export function ecarte(resultat) {
  if (!resultat) return false;
  if (resultat.verdict === "absent") return true;
  return resultat.verdict === "indecis" && (resultat.vains ?? 0) >= ESSAIS_VAINS_MAX;
}

/** L'empreinte des clés d'un fournisseur : une clé remplacée annule les
 *  résultats de l'ancienne. OmniRoute ne rend que des clés masquées. */
export function empreinteDesCles(connexions, provider) {
  const cles = connexions
    .filter((c) => c.provider === provider)
    .map((c) => `${c.id}:${c.apiKey ?? ""}`)
    .sort();
  return createHash("sha256").update(cles.join("|")).digest("hex").slice(0, 12);
}

/** Les résultats qui valent pour les clés actuelles. */
export function sondesDesCles(sondes, connexions) {
  const empreintes = new Map();
  const valables = {};
  for (const [modele, r] of Object.entries(sondes)) {
    const provider = modele.split("/")[0];
    if (!empreintes.has(provider)) empreintes.set(provider, empreinteDesCles(connexions, provider));
    if (r?.verdict && r.cle === empreintes.get(provider)) valables[modele] = r;
  }
  return valables;
}

/** Les connexions actives. */
export async function connexionsActives(passerelle) {
  const { connections = [] } = await gestion(passerelle, "/api/providers");
  return connections.filter((c) => c.isActive !== false);
}

/** Les modèles qu'une connexion publie. */
export async function modelesDe(passerelle, connexion) {
  const r = await gestion(passerelle, `/api/providers/${encodeURIComponent(connexion.id)}/models`);
  return (r.models || []).map((m) => m.id).filter(Boolean);
}

/** Une requête de gestion qui exige une clé « manage » (la synchronisation). */
async function avecCleDeGestion(passerelle, action) {
  const cle = await gestion(passerelle, "/api/keys", {
    method: "POST",
    body: JSON.stringify({ name: "Locaryn (synchronisation, temporaire)", scopes: ["manage"] }),
  });
  try {
    return await action(cle.key);
  } finally {
    await gestion(passerelle, `/api/keys/${encodeURIComponent(cle.id)}`, { method: "DELETE" }).catch(
      (e) => console.error(`clé temporaire ${cle.id} non retirée : ${e.message}`),
    );
  }
}

/**
 * Ouvrir tout le catalogue d'un fournisseur gratuit, puis le synchroniser.
 *
 * OmniRoute règle une connexion NVIDIA sur « modèles gratuits seulement »
 * d'après sa propre liste, qui n'en compte que trois — dont un refusé. Tout le
 * reste était refusé (« not available in the active live catalog »).
 */
export async function synchroniser(passerelle, connexion) {
  if (!synchroAFaire(passerelle, connexion)) return false;
  const ouvrir = TOUT_GRATUIT.has(connexion.provider) && connexion.providerSpecificData?.importFreeModelsOnly === true;
  const id = encodeURIComponent(connexion.id);
  if (ouvrir) {
    await gestion(passerelle, `/api/providers/${id}`, {
      method: "PUT",
      body: JSON.stringify({ providerSpecificData: { importFreeModelsOnly: false } }),
    });
  }
  const r = await avecCleDeGestion(passerelle, async (cle) => {
    const reponse = await fetch(`${adresse()}/api/providers/${id}/sync-models`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cle}`, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(120_000),
    });
    if (!reponse.ok) throw new Error(`synchronisation de ${connexion.provider} : HTTP ${reponse.status}`);
    return reponse.json();
  });
  noterSynchro(passerelle, connexion);
  console.log(`${connexion.provider} : ${r.syncedModels ?? "?"} modèles synchronisés`);
  return true;
}

/**
 * OmniRoute met de côté un modèle qui vient d'échouer et répond 429 à sa
 * place : c'est la raison du blocage qui dit si le modèle est absent du
 * compte ou si le fournisseur demande de ralentir.
 */
async function verdictDuBlocage(passerelle, modele) {
  const { lockouts = [] } = await gestion(passerelle, "/api/rate-limits");
  const blocage = lockouts.find((b) => `${b.provider}/${b.model}` === modele);
  return blocage?.reason === "model_not_found" ? "absent" : "limite";
}

/** Essayer un modèle : une requête d'un jeton. */
async function essayer(passerelle, jeton, modele) {
  const debut = Date.now();
  try {
    const r = await fetch(`${adresse()}/v1/chat/completions`, {
      method: "POST",
      headers: { "x-omniroute-cli-token": jeton, "Content-Type": "application/json" },
      body: JSON.stringify({ model: modele, messages: [{ role: "user", content: "OK" }], max_tokens: 1, stream: false }),
      signal: AbortSignal.timeout(DELAI_ESSAI_MS),
    });
    const corps = await r.text();
    const verdict = corps.includes("model_cooldown")
      ? await verdictDuBlocage(passerelle, modele)
      : classer(r.status, corps);
    return { verdict, statut: r.status, ms: Date.now() - debut, a: Date.now() };
  } catch (e) {
    const erreur = String(e?.name ?? e);
    return { verdict: "indecis", statut: 0, ms: Date.now() - debut, a: Date.now(), erreur };
  }
}

/** Le rythme des essais : un départ toutes les `ESPACEMENT_MS`, et une pause
 *  commune quand le fournisseur dit stop. */
class Rythme {
  prochain = Date.now();
  pauses = 0;

  async attendreSonTour() {
    const depart = Math.max(Date.now(), this.prochain);
    this.prochain = depart + ESPACEMENT_MS;
    if (depart > Date.now()) await new Promise((r) => setTimeout(r, depart - Date.now()));
  }

  /** Faux : assez de pauses, les essais reprendront plus tard. */
  limiteAtteinte() {
    const reprise = Date.now() + PAUSE_LIMITE_MS;
    // Les essais partis en même temps voient la même limite : une seule pause.
    if (this.prochain < reprise - ESPACEMENT_MS * EN_PARALLELE) {
      this.prochain = reprise;
      this.pauses += 1;
    }
    return this.pauses <= PAUSES_MAX;
  }
}

/**
 * Essayer les modèles d'un fournisseur, au rythme qu'il tolère ; chaque
 * résultat est gardé aussitôt. S'arrête si la clé est refusée (tous les
 * modèles diraient la même chose) ou si la limite de débit persiste ; le
 * fournisseur est alors laissé au repos.
 */
export async function essayerTout(passerelle, provider, modeles, cle) {
  const jeton = jetonLocal(passerelle);
  const sondes = lireSondes(passerelle);
  const rythme = new Rythme();
  const file = [...modeles];
  let refus = 0;
  let arret = null;
  async function ouvrier() {
    while (file.length && !arret) {
      const modele = file.shift();
      await rythme.attendreSonTour();
      if (arret) return;
      const resultat = await essayer(passerelle, jeton, modele);
      if (resultat.verdict === "limite") {
        file.push(modele);
        if (!rythme.limiteAtteinte()) {
          arret = "limite de débit";
          mettreAuRepos(passerelle, provider, cle);
        }
        continue;
      }
      if (resultat.verdict === "cle") refus += 1;
      else if (resultat.verdict === "ok") refus = 0;
      if (refus >= REFUS_DE_CLE) arret = "clé refusée";
      const vains = resultat.verdict === "indecis" ? (sondes[modele]?.vains ?? 0) + 1 : 0;
      sondes[modele] = { ...resultat, vains, cle };
      ecrireSondes(passerelle, sondes);
    }
  }
  await Promise.all(Array.from({ length: EN_PARALLELE }, ouvrier));
  if (arret) console.log(`essais arrêtés : ${arret}, ${file.length} modèles restants`);
  return sondes;
}

/** Ce processus vit-il encore ? */
function vivant(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Un essai est-il déjà en cours ? Celui d'un processus mort ne compte pas :
 *  Locaryn fermé pendant les essais les laissait bloqués un quart d'heure. */
export function essaiEnCours(passerelle) {
  const { a = 0, pid } = lireJson(fichierVerrou(passerelle), "verrou des essais");
  if (Date.now() - a > HEURE) return false;
  return pid === process.pid || (pid ? vivant(pid) : false);
}

export function poserVerrou(passerelle) {
  writeFileSync(fichierVerrou(passerelle), JSON.stringify({ pid: process.pid, a: Date.now() }));
}

export function leverVerrou(passerelle) {
  const f = fichierVerrou(passerelle);
  if (existsSync(f)) writeFileSync(f, JSON.stringify({ a: 0 }));
}

/**
 * Lancer les essais en arrière-plan, sans attendre ni fenêtre.
 *
 * `detached` les laisse finir après la commande qui les lance, mais Windows
 * ignore alors `windowsHide` et ne leur donne aucune console : tout programme
 * lancé depuis `sonder.mjs` doit porter `windowsHide`, sinon il ouvre la sienne.
 */
export function essaisEnArrierePlan(passerelle) {
  if (essaiEnCours(passerelle)) return;
  // Le verrou est posé par l'enfant, une demi-seconde plus tard : sans cette
  // trace, deux lectures rapprochées de la liste en lançaient deux.
  const { lance = 0 } = lireJson(fichierVerrou(passerelle), "verrou des essais");
  if (Date.now() - lance < 10_000) return;
  writeFileSync(fichierVerrou(passerelle), JSON.stringify({ a: 0, lance: Date.now() }));
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "sonder.mjs");
  const enfant = spawn(process.execPath, [script, passerelle], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  enfant.unref();
}
