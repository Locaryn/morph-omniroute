// Une limite de débit qui persiste laisse le fournisseur tranquille :
// node --test tests/repos.test.mjs
//
// La passerelle est remplacée par un petit serveur qui répond toujours 429, et
// les attentes par des minuteries immédiates.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { auRepos, essayerTout, lireSondes, mettreAuRepos } from "../bin/catalogue.mjs";

const MINUTE = 60_000;

test("le repos vaut dix minutes, pour cette clé seulement", () => {
  const dossier = mkdtempSync(path.join(os.tmpdir(), "locaryn-repos-"));
  try {
    assert.equal(auRepos(dossier, "nvidia", "a", 0), false);
    mettreAuRepos(dossier, "nvidia", "a", 0);
    assert.equal(auRepos(dossier, "nvidia", "a", 9 * MINUTE), true);
    assert.equal(auRepos(dossier, "nvidia", "a", 11 * MINUTE), false);
    assert.equal(auRepos(dossier, "nvidia", "b", MINUTE), false, "clé remplacée");
    assert.equal(auRepos(dossier, "groq", "a", MINUTE), false, "autre fournisseur");
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});

test("la limite persistante arrête les essais et met au repos", async (t) => {
  const dossier = mkdtempSync(path.join(os.tmpdir(), "locaryn-repos-"));
  let requetes = 0;
  const serveur = http.createServer((demande, reponse) => {
    demande.resume();
    requetes += 1;
    reponse.writeHead(429, { "Content-Type": "application/json" });
    reponse.end('{"error":"rate limited"}');
  });
  await new Promise((pret) => serveur.listen(0, "127.0.0.1", pret));
  const portAvant = process.env.PORT;
  process.env.PORT = String(serveur.address().port);
  // Les pauses font avancer l'horloge au lieu d'attendre.
  let maintenant = Date.now();
  t.mock.method(Date, "now", () => maintenant);
  const minuterie = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (action, delai, ...reste) => {
    if (delai >= 1_000) {
      const echeance = maintenant + delai;
      // Les arguments suivent : le client HTTP de Node pose aussi des minuteries.
      return minuterie((...args) => {
        maintenant = Math.max(maintenant, echeance);
        action(...args);
      }, 1, ...reste);
    }
    return minuterie(action, delai, ...reste);
  });
  try {
    await essayerTout(dossier, "nvidia", ["nvidia/a", "nvidia/b", "nvidia/c", "nvidia/d"], "cle");
    assert.ok(requetes > 0 && requetes < 30, `${requetes} requêtes`);
    assert.deepEqual(lireSondes(dossier), {}, "une limite ne juge aucun modèle");
    assert.equal(auRepos(dossier, "nvidia", "cle"), true);
  } finally {
    if (portAvant === undefined) delete process.env.PORT;
    else process.env.PORT = portAvant;
    serveur.closeAllConnections();
    serveur.close();
    rmSync(dossier, { recursive: true, force: true });
  }
});
