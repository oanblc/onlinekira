import { storage } from '../adapters/index.ts';
import type { Q } from '../db/pool.ts';
import { bad } from '../lib/errors.ts';

export const DEMO_IMG = /^[A-Za-z0-9_-]+\.(jpg|jpeg|png)$/;

/** imageBase64 -> diske yazılır, /files/:id döner; demoImage -> dosya adı olduğu gibi döner. */
export async function resolveImage(q: Q, owner: string, leaseId: string | null, b: { imageBase64?: string; demoImage?: string }, kind = 'photo'): Promise<string> {
  if (b.imageBase64) {
    let saved;
    try { saved = await storage.save(b.imageBase64); } catch (e: any) { throw bad(e?.message === 'too_big' ? 'Fotoğraf çok büyük (en fazla 8 MB).' : 'Fotoğraf okunamadı.', 'invalid_image'); }
    await q.query('INSERT INTO files(id,owner_id,lease_id,kind,mime,path,size) VALUES ($1,$2,$3,$4,$5,$6,$7)', [saved.id, owner, leaseId, kind, saved.mime, saved.path, saved.size]);
    return `/files/${saved.id}`;
  }
  if (b.demoImage) {
    if (!DEMO_IMG.test(b.demoImage)) throw bad('Geçersiz görsel adı.', 'invalid_image');
    return b.demoImage;
  }
  throw bad('Fotoğraf gerekli (imageBase64 veya demoImage).', 'image_required');
}
