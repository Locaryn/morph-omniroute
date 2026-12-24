// Parler à l'API de gestion d'OmniRoute comme le fait sa propre CLI : un HMAC
// du machine-id, accepté sur la boucle locale seulement. Aucun mot de passe,
// aucune clé.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";

const SEL_PAR_DEFAUT = "omniroute-cli-auth-v1";

/**
 * L'identifiant de la machine sous Windows, sous la forme que donne
 * `node-machine-id` (`machineIdSync(true)`).
 *
 * Lu ici plutôt que par ce paquet : il lance `cmd.exe` et `REG.exe` sans
 * `windowsHide`. Depuis `sonder.mjs`, détaché et donc sans console à prêter,
 * une fenêtre noire s'ouvrait à chaque requête de gestion.
 */
function identifiantWindows() {
  const systeme = process.env.SystemRoot || "C:\\Windows";
  const dossier = process.env.PROCESSOR_ARCHITEW6432 ? "Sysnative" : "System32";
  const sortie = execFileSync(
    path.join(systeme, dossier, "reg.exe"),
    ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
    { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const valeur = sortie.split("REG_SZ")[1]?.replace(/\s+/g, "").toLowerCase();
  if (!valeur) throw new Error("identifiant de la machine illisible dans le registre");
  return valeur;
}

function identifiantMachine(dossierPasserelle) {
  if (process.platform === "win32") return identifiantWindows();
  const exiger = createRequire(path.join(dossierPasserelle, "node_modules", "noop.js"));
  const machine = exiger("node-machine-id");
  const machineIdSync = machine.machineIdSync || machine.default?.machineIdSync;
  return machineIdSync(true);
}

/** Calculé une fois par processus : l'identifiant de la machine ne change pas. */
let jeton = null;

/** Le jeton local, celui que la CLI d'OmniRoute calcule elle-même. */
export function jetonLocal(dossierPasserelle) {
  if (!jeton) {
    const sel = process.env.OMNIROUTE_CLI_SALT || SEL_PAR_DEFAUT;
    jeton = crypto.createHmac("sha256", identifiantMachine(dossierPasserelle)).update(sel).digest("hex");
  }
  return jeton;
}

/** L'adresse de la passerelle sur la boucle locale. */
export function adresse() {
  return `http://127.0.0.1:${process.env.PORT || "20128"}`;
}

/** Une requête de gestion ; une réponse hors 2xx est une erreur. */
export async function gestion(dossierPasserelle, chemin, options = {}) {
  const reponse = await fetch(adresse() + chemin, {
    ...options,
    headers: {
      "x-omniroute-cli-token": jetonLocal(dossierPasserelle),
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!reponse.ok) throw new Error(`${chemin} : HTTP ${reponse.status}`);
  return reponse.json();
}
