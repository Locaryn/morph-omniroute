#!/usr/bin/env node
// Les modèles qu'OmniRoute sert vraiment, pour `cloud_provider.local.available_models`.
//
// `/v1/models` publie aussi les modèles des fournisseurs non connectés, et ce
// qu'une connexion publie n'est pas ce que le compte peut appeler. Pour une
// connexion gratuite, la réponse vient des essais (catalogue.mjs) : un modèle
// que le compte ne sert pas est écarté, un modèle pas encore essayé — ou dont
// l'essai n'a rien prouvé — est gardé, et l'essai part en arrière-plan. Une
// connexion payante garde sa liste : l'essayer coûterait.
//
// `connections` dit où en est chaque compte, en clair : une clé refusée ne se
// voyait que par une liste vide, alors qu'OmniRoute la montre « connectée ».
//
// Usage : node disponibles.mjs <dossier de la passerelle>
// Sortie : {"models":[{"id":"nvidia/openai/gpt-oss-20b","free":true}, …],
//           "pending":3,"connections":[{"id","label","state","detail","models"}]}

import {
  auRepos,
  connexionsActives,
  ecarte,
  empreinteDesCles,
  essaisEnArrierePlan,
  essayable,
  frais,
  gratuite,
  lireSondes,
  modelesDe,
  sondesDesCles,
  specialise,
  synchroAFaire,
} from "./catalogue.mjs";
import { nom } from "./noms.mjs";

/** Un compte que l'on n'essaie pas : ce qu'OmniRoute en dit lui-même. */
function compteNonEssaye(connexion, ids) {
  const enDefaut = ["error", "expired", "invalid", "credits_exhausted", "banned"].includes(connexion.testStatus);
  const detail = enDefaut
    ? `OmniRoute signale une erreur sur ce compte${connexion.lastError ? ` : ${connexion.lastError}` : "."}`
    : `${ids.length} modèles`;
  return {
    garder: ids.map((id) => `${connexion.provider}/${id}`),
    enAttente: 0,
    compte: { state: enDefaut ? "error" : "ok", detail },
  };
}

/** Un compte gratuit : ce que les essais ont montré. */
function compteEssaye(connexion, ids, sondes, synchro) {
  const label = nom(connexion.provider);
  const modeles = ids.filter((id) => !specialise(id)).map((id) => `${connexion.provider}/${id}`);
  const verdicts = modeles.map((m) => sondes[m]);
  const repondent = verdicts.filter((r) => r?.verdict === "ok").length;
  const refus = verdicts.filter((r) => r?.verdict === "cle").length;
  if (refus > 0 && repondent === 0) {
    const detail =
      `${label} refuse cette clé (elle a pu expirer, être révoquée ou mal copiée). ` +
      `Créez-en une autre chez ${label}, puis remplacez-la dans le tableau de bord.`;
    // Les autres modèles diraient la même chose : on redemande de temps en temps.
    const aRevoir = verdicts.some((r) => r?.verdict === "cle" && !frais(r));
    return { garder: [], enAttente: 0, relancer: aRevoir, compte: { state: "error", detail } };
  }
  const garder = modeles.filter((m) => !ecarte(sondes[m]));
  const enAttente = verdicts.filter((r) => !frais(r)).length;
  if (modeles.length === 0) {
    const detail = synchro
      ? `Lecture des modèles de ${label}…`
      : `${label} n'a donné aucun modèle : vérifiez la clé dans le tableau de bord.`;
    return { garder, enAttente: synchro ? 1 : 0, compte: { state: synchro ? "pending" : "error", detail } };
  }
  if (enAttente > 0) {
    const faits = modeles.length - enAttente;
    const detail = `${repondent} modèles répondent, ${faits} vérifiés sur ${modeles.length}`;
    return { garder, enAttente, compte: { state: "pending", detail } };
  }
  const detail = repondent
    ? `${repondent} modèles répondent sur ${modeles.length} publiés`
    : `Aucun des ${modeles.length} modèles publiés n'est ouvert à ce compte.`;
  return { garder, enAttente, compte: { state: repondent ? "ok" : "error", detail } };
}

/** Une connexion : ses modèles à proposer, et où elle en est. */
async function examiner(passerelle, connexion, sondes, cle) {
  const base = { id: connexion.id, label: nom(connexion.provider) };
  let ids;
  try {
    ids = await modelesDe(passerelle, connexion);
  } catch (e) {
    console.error(`connexion ${connexion.provider} : ${e.message}`);
    const detail = `OmniRoute n'a pas pu lire les modèles de ${base.label} (${e.message}).`;
    return { modeles: [], enAttente: 0, relancer: false, compte: { ...base, state: "error", detail, models: 0 } };
  }
  const essaye = essayable(connexion);
  const synchro = essaye && synchroAFaire(passerelle, connexion);
  const r = essaye ? compteEssaye(connexion, ids, sondes, synchro) : compteNonEssaye(connexion, ids);
  const libre = gratuite(connexion);
  return {
    modeles: r.garder.map((id) => (libre || id.endsWith(":free") ? { id, free: true } : { id })),
    enAttente: r.enAttente,
    relancer: synchro || ((r.enAttente > 0 || r.relancer === true) && !auRepos(passerelle, connexion.provider, cle)),
    compte: { ...base, ...r.compte, models: r.garder.length },
  };
}

async function principal() {
  const passerelle = process.argv[2];
  if (!passerelle) throw new Error("dossier de la passerelle manquant");
  const connexions = await connexionsActives(passerelle);
  const sondes = sondesDesCles(lireSondes(passerelle), connexions);
  const vus = await Promise.all(
    connexions.map((c) => examiner(passerelle, c, sondes, empreinteDesCles(connexions, c.provider))),
  );
  if (vus.some((v) => v.relancer)) essaisEnArrierePlan(passerelle);
  process.stdout.write(
    JSON.stringify({
      models: vus.flatMap((v) => v.modeles),
      pending: vus.reduce((n, v) => n + v.enAttente, 0),
      connections: vus.map((v) => v.compte),
    }),
  );
}

principal().catch((e) => {
  console.error(`modèles disponibles illisibles : ${e.message}`);
  process.exit(1);
});
