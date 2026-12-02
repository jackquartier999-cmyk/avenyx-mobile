// Déchiffrement du jeton de données avec WebCrypto : même schéma que DataAccess.cs et prepare-data-access.mjs.
// PBKDF2-SHA256 → AES-256-GCM, données associées « avenyx-data:<Compte> ». Retourne null si le mot de passe est faux.
export async function openAccess(doc, account, password) {
  if (!doc || doc.format !== 1 || doc.kdf !== "PBKDF2-SHA256" || doc.cipher !== "AES-256-GCM" || !doc.accounts) return null;
  const item = doc.accounts[account];
  if (!item || !password) return null;
  const bytes = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey({name: "PBKDF2", hash: "SHA-256", salt: bytes(item.salt), iterations: doc.iterations},
    material, {name: "AES-GCM", length: 256}, false, ["decrypt"]);
  try {
    const clear = await subtle.decrypt({name: "AES-GCM", iv: bytes(item.iv), additionalData: new TextEncoder().encode("avenyx-data:" + account), tagLength: 128},
      key, bytes(item.data));
    return {repository: doc.repository, token: new TextDecoder().decode(clear)};
  } catch {
    return null;
  }
}
