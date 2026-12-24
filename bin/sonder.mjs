#!/usr/bin/env node
// Essayer, en arrière-plan, les modèles dont on ne sait pas encore s'ils
// répondent (voir catalogue.mjs). Lancé par `disponibles.mjs` et `regler.mjs`,
// jamais attendu : la liste se précise à mesure que les résultats arrivent.
//
// Usage : node sonder.mjs <dossier de la passerelle>

import {
  auRepos,
  connexionsActives,
  empreinteDesCles,
  essaiEnCours,
  essayable,
  essayerTout,
  frais,
  leverVerrou,
  lireSondes,
  modelesDe,
  poserVerrou,
  sondesDesCles,
  specialise,
  synchroniser,
} from "./catalogue.mjs";

/** Les modèles d'une connexion qui attendent un essai, les inconnus d'abord. */
function aEssayer(provider, ids, sondes) {
  const candidats = ids.filter((id) => !specialise(id)).map((id) => `${provider}/${id}`);
  const inconnus = candidats.filter((m) => !sondes[m]);
  const perimes = candidats.filter((m) => sondes[m] && !frais(sondes[m]));
  return [...inconnus, ...perimes];
}

async function principal() {
  const passerelle = process.argv[2];
  if (!passerelle) throw new Error("dossier de la passerelle manquant");
  if (essaiEnCours(passerelle)) return;
  poserVerrou(passerelle);
  try {
    const connexions = (await connexionsActives(passerelle)).filter(essayable);
    const sondes = sondesDesCles(lireSondes(passerelle), connexions);
    // Un fournisseur à la fois : chacun a sa limite, et une clé refusée chez
    // l'un n'arrête pas les essais des autres.
    const files = new Map();
    for (const c of connexions) {
      await synchroniser(passerelle, c).catch((e) => console.error(e.message));
      const ids = await modelesDe(passerelle, c);
      files.set(c.provider, [...(files.get(c.provider) ?? []), ...aEssayer(c.provider, ids, sondes)]);
    }
    for (const [provider, file] of files) {
      const uniques = [...new Set(file)];
      const cle = empreinteDesCles(connexions, provider);
      if (uniques.length && !auRepos(passerelle, provider, cle)) {
        await essayerTout(passerelle, provider, uniques, cle);
      }
    }
  } finally {
    leverVerrou(passerelle);
  }
}

principal().catch((e) => {
  console.error(`essais des modèles interrompus : ${e.message}`);
  process.exit(1);
});
