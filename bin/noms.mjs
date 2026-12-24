// Le nom lisible des fournisseurs qu'OmniRoute désigne par un identifiant.

const NOMS = {
  nvidia: "NVIDIA",
  codex: "Codex",
  claude: "Claude",
  openrouter: "OpenRouter",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  groq: "Groq",
  mistral: "Mistral",
};

export const nom = (fournisseur) => NOMS[fournisseur] ?? fournisseur;
