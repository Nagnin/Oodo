// Stockage des images sur disque (volume dédié) au lieu de la base de données.
// Les images arrivent encore en « data URL » depuis le frontend ; elles sont vérifiées (contenu réel, taille),
// écrites sous un nom dérivé de leur empreinte (SHA-256 : pas de doublon, pas de nom choisi par l'utilisateur)
// et le document ne garde que l'URL publique `/uploads/<empreinte>.<ext>`.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || 'uploads');
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const IMAGE_FIELDS = { products: ['img'], shops: ['logo', 'cover'] };

export class ImageError extends Error {}

// Formats acceptés, reconnus à leur contenu (jamais au type annoncé). Le SVG est refusé : il peut contenir du script.
const SIGNATURES = [
  { ext: 'png', mime: 'image/png', test: b => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'jpg', mime: 'image/jpeg', test: b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'gif', mime: 'image/gif', test: b => b.length > 6 && ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1')) },
  { ext: 'webp', mime: 'image/webp', test: b => b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];
export const MIME_BY_EXT = Object.fromEntries(SIGNATURES.map(s => [s.ext, s.mime]));
const DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
export const isDataUrl = value => typeof value === 'string' && value.startsWith('data:');

export async function storeDataUrl(dataUrl, dir = UPLOAD_DIR) {
  const match = DATA_URL.exec(dataUrl);
  if (!match) throw new ImageError('Image invalide : formats acceptés JPG, PNG, WebP et GIF.');
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageError('Image trop lourde (2 Mo maximum).');
  const kind = SIGNATURES.find(s => s.test(bytes));
  if (!kind) throw new ImageError("Le contenu du fichier n'est pas une image valide (JPG, PNG, WebP ou GIF).");
  const name = `${createHash('sha256').update(bytes).digest('hex')}.${kind.ext}`;
  await fs.mkdir(dir, { recursive: true });
  const target = path.join(dir, name);
  const exists = await fs.stat(target).then(() => true, () => false);
  if (!exists) {
    // Écriture atomique : un lecteur ne voit jamais un fichier à moitié écrit.
    const tmp = path.join(dir, `.${randomBytes(6).toString('hex')}.tmp`);
    await fs.writeFile(tmp, bytes, { mode: 0o644 });
    await fs.rename(tmp, target);
  }
  return `/uploads/${name}`;
}

// Remplace chaque champ image contenant une data URL par son URL de fichier. Renvoie une copie du document.
export async function externalizeImages(doc, fields, dir = UPLOAD_DIR) {
  if (!doc || typeof doc !== 'object' || !fields?.length) return doc;
  const out = { ...doc };
  for (const field of fields) {
    if (isDataUrl(out[field])) out[field] = await storeDataUrl(out[field], dir);
  }
  return out;
}
