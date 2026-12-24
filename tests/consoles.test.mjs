// Aucune fenêtre noire sous Windows : node --test tests/consoles.test.mjs
//
// `sonder.mjs` tourne détaché, donc sans console à prêter à ce qu'il lance.
// Le paquet `node-machine-id` y ouvrait une fenêtre (`cmd.exe` puis `REG.exe`)
// à chaque requête de gestion.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { jetonLocal } from "../bin/jeton.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin");
const LANCEMENT = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\(/g;

test("chaque programme lancé porte windowsHide", () => {
  for (const nom of readdirSync(BIN).filter((n) => n.endsWith(".mjs"))) {
    const texte = readFileSync(path.join(BIN, nom), "utf8");
    if (!texte.includes("node:child_process")) continue;
    for (const { index } of texte.matchAll(LANCEMENT)) {
      const appel = texte.slice(index, texte.indexOf(");", index));
      assert.match(appel, /windowsHide: true/, `${nom} : ${appel.split("\n")[0]}`);
    }
  }
});

test("sous Windows, le jeton se calcule sans node-machine-id", { skip: process.platform !== "win32" }, () => {
  const passerelle = mkdtempSync(path.join(os.tmpdir(), "locaryn-jeton-"));
  try {
    const paquet = path.join(passerelle, "node_modules", "node-machine-id");
    mkdirSync(paquet, { recursive: true });
    writeFileSync(path.join(paquet, "index.js"), 'throw new Error("ce paquet ouvre une console");');
    assert.match(jetonLocal(passerelle), /^[0-9a-f]{64}$/);
  } finally {
    rmSync(passerelle, { recursive: true, force: true });
  }
});
