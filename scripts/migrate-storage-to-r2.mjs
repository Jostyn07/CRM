// Ruta: scripts/migrate-storage-to-r2.mjs
// Migra los archivos viejos de Supabase Storage a Cloudflare R2.
// Se ejecuta LOCAL (nunca en el navegador): usa la service role y claves R2.
//
//   node scripts/migrate-storage-to-r2.mjs --dry-run
//   node scripts/migrate-storage-to-r2.mjs --only=chat --limit=200
//   node scripts/migrate-storage-to-r2.mjs --delete
//   node scripts/migrate-storage-to-r2.mjs --delete-only
//
// Variables de entorno: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET (crm)
// Dependencia (no está en package.json):  npm install --no-save aws4fetch
//
// Qué migra (solo filas cuya ruta NO empieza con "r2:"):
//   chat      chat_messages.attachment_path  (bucket chat-files → R2 "<ruta>")
//             y, por cada archivo, también ticket_attachments.path y
//             chat_message_deletions.attachment_path con la misma ruta
//   tickets   ticket_attachments.path que no venga de un mensaje del chat
//   wa        wa_messages.media_path         (bucket whatsapp-media → R2 "wa/<ruta>")
// Se omiten los stickers (".../stickers/...", pesan KB, se quedan en Supabase).
//
// Por archivo: descarga de Supabase → sube a R2 con la MISMA clave → verifica
// el tamaño con HEAD → actualiza la ruta a "r2:<clave>" → (con --delete) lo
// borra de Supabase. Idempotente y reanudable: lo ya migrado tiene "r2:" y no
// vuelve a procesarse; si el objeto ya está en R2 con el mismo tamaño no se
// vuelve a subir.
//
// Opciones
//   --dry-run        no descarga, no sube, no escribe: solo cuenta
//   --delete         tras verificar y actualizar, borra el original de Supabase
//   --delete-only    no migra; borra de Supabase lo que ya está en R2 (verifica
//                    con HEAD que existe en R2 antes de borrar)
//   --only=chat|tickets|wa   limita a una parte (se puede repetir separado por coma)
//   --limit=N        máximo de archivos distintos a procesar (por tipo)
//   --concurrency=N  archivos en paralelo (por defecto 4)
//   --batch=N        filas leídas por tanda (por defecto 200)
//   --log=archivo    por defecto scripts/migrate-r2-AAAA-MM-DD.log

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { AwsClient } from 'aws4fetch';

// ---------------------------------------------------------------- argumentos
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? true];
  }),
);
const DRY = !!args['dry-run'];
const DELETE = !!args.delete;
const DELETE_ONLY = !!args['delete-only'];
const ONLY = new Set(String(args.only || 'chat,tickets,wa').split(','));
const LIMIT = Number(args.limit || 0) || Infinity;
const CONC = Math.max(1, Number(args.concurrency || 4));
const BATCH = Math.max(10, Number(args.batch || 200));
const LOG_FILE = String(args.log || path.join('scripts', `migrate-r2-${new Date().toISOString().slice(0, 10)}.log`));
const MAX_BYTES = 200 * 1024 * 1024; // los límites de la app son 50 MB; esto es solo un tope de seguridad

// ---------------------------------------------------------------- entorno
const need = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Faltan variables de entorno: ${missing.join(', ')}`);
  process.exit(1);
}
const BUCKET_R2 = process.env.R2_BUCKET || 'crm';
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const r2 = new AwsClient({
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  service: 's3',
  region: 'auto',
});
const R2_BASE = `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${BUCKET_R2}`;
const r2Url = (key) => `${R2_BASE}/${key.split('/').map(encodeURIComponent).join('/')}`;

// ---------------------------------------------------------------- utilidades
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + '\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retry(fn, what, tries = 3) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(500 * i * i);
    }
  }
  throw new Error(`${what}: ${last?.message || last}`);
}
async function pool(items, worker) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONC, items.length) }, async () => {
      while (i < items.length) {
        const item = items[i++];
        await worker(item);
      }
    }),
  );
}

const stats = {};
const stat = (area, k, n = 1) => {
  stats[area] ??= {};
  stats[area][k] = (stats[area][k] || 0) + n;
};

// Tamaño de un objeto en R2 (null si no existe)
async function r2Size(key) {
  const res = await r2.fetch(r2Url(key), { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HEAD ${res.status}`);
  return Number(res.headers.get('content-length'));
}

// ---------------------------------------------------------------- migración de un archivo
// area: etiqueta para estadísticas. bucket: bucket de Supabase. prefix: "" o "wa/".
// updates: lista de { table, column } cuyo valor == ruta vieja pasa a "r2:<ruta>".
async function migrateOne({ area, bucket, prefix, p, mime, updates }) {
  const key = prefix + p;
  const newPath = `r2:${p}`;
  try {
    if (DRY) {
      stat(area, 'por_migrar');
      return;
    }
    let size = await retry(() => r2Size(key), 'HEAD R2');
    let bytes = null;
    // 1) descargar y subir (si en R2 no está completo)
    const dl = await sb.storage.from(bucket).download(p);
    if (dl.error || !dl.data) {
      const msg = String(dl.error?.message || dl.error || '');
      if (size != null) {
        // ya está en R2 y en Supabase no existe: solo falta actualizar la ruta
        bytes = size;
      } else {
        log(`FALTA ${area} ${p} (no existe en Supabase Storage: ${msg})`);
        stat(area, 'faltan_en_supabase');
        return;
      }
    } else {
      const buf = Buffer.from(await dl.data.arrayBuffer());
      if (buf.length > MAX_BYTES) {
        log(`OMITIDO ${area} ${p} (${buf.length} bytes supera el tope de seguridad)`);
        stat(area, 'omitidos_grandes');
        return;
      }
      bytes = buf.length;
      if (size !== bytes) {
        await retry(async () => {
          const res = await r2.fetch(r2Url(key), {
            method: 'PUT',
            body: buf,
            headers: { 'Content-Type': mime || dl.data.type || 'application/octet-stream' },
          });
          if (!res.ok) throw new Error(`PUT ${res.status} ${(await res.text()).slice(0, 200)}`);
        }, 'PUT R2');
        stat(area, 'subidos');
        stat(area, 'bytes', bytes);
      } else {
        stat(area, 'ya_en_r2');
      }
    }
    // 2) verificar tamaño en R2
    size = await retry(() => r2Size(key), 'HEAD R2 (verificación)');
    if (size !== bytes) throw new Error(`tamaño distinto en R2 (${size} vs ${bytes})`);

    // 3) actualizar las rutas en la base
    for (const { table, column } of updates) {
      // chat_messages tiene un trigger que solo deja editar al autor: usar la RPC
      // chat_r2_relink (migración 20261201_05), que solo añade el prefijo 'r2:'.
      const { error } = table === 'chat_messages'
        ? await sb.rpc('chat_r2_relink', { p_path: p })
        : await sb.from(table).update({ [column]: newPath }).eq(column, p);
      if (error) throw new Error(`UPDATE ${table}.${column}: ${error.message}`);
    }
    stat(area, 'migrados');

    // 4) borrar el original de Supabase (solo con --delete)
    if (DELETE) {
      const { error } = await sb.storage.from(bucket).remove([p]);
      if (error) log(`AVISO ${area} ${p}: no se pudo borrar de Supabase (${error.message})`);
      else stat(area, 'borrados_de_supabase');
    }
    log(`OK ${area} ${p} (${bytes} bytes)`);
  } catch (e) {
    stat(area, 'errores');
    log(`ERROR ${area} ${p}: ${e.message}`);
  }
}

// ---------------------------------------------------------------- recorrido por tablas
// Lee por tanda (paginación por id: las filas con error no se repiten en bucle),
// junta rutas distintas y las migra con concurrencia limitada.
async function runTable({ area, table, column, mimeColumn, bucket, prefix, extraUpdates, skipSql }) {
  let lastId = null;
  let processed = 0;
  const seen = new Set();
  for (;;) {
    let q = sb.from(table).select(`id, ${column}${mimeColumn ? `, ${mimeColumn}` : ''}`).not(column, 'is', null).not(column, 'like', 'r2:%').order('id').limit(BATCH);
    if (skipSql) q = q.not(column, 'like', skipSql);
    if (lastId != null) q = q.gt('id', lastId);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    if (!data.length) break;
    lastId = data[data.length - 1].id;
    const jobs = [];
    for (const r of data) {
      const p = r[column];
      if (seen.has(p)) continue;
      seen.add(p);
      if (processed >= LIMIT) continue;
      processed++;
      jobs.push({
        area,
        bucket,
        prefix,
        p,
        mime: mimeColumn ? r[mimeColumn] : null,
        updates: [{ table, column }, ...(extraUpdates || [])],
      });
    }
    await pool(jobs, migrateOne);
    log(`... ${area}: ${processed} archivos distintos revisados`);
    if (processed >= LIMIT) break;
  }
}

// Limpieza: borra de Supabase lo que ya figura como "r2:" y existe en R2
async function deleteOnly({ area, table, column, bucket, prefix }) {
  let lastId = null;
  let n = 0;
  for (;;) {
    let q = sb.from(table).select(`id, ${column}`).like(column, 'r2:%').order('id').limit(BATCH);
    if (lastId != null) q = q.gt('id', lastId);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    if (!data.length) break;
    lastId = data[data.length - 1].id;
    const paths = [...new Set(data.map((r) => r[column].replace(/^r2:/, '')))].filter((p) => !p.includes('/stickers/'));
    await pool(paths, async (p) => {
      try {
        if ((await retry(() => r2Size(prefix + p), 'HEAD R2')) == null) {
          stat(area, 'no_borrados_sin_copia_en_r2');
          log(`SIN COPIA EN R2, no se borra ${area} ${p}`);
          return;
        }
        if (DRY) {
          stat(area, 'borrables');
          return;
        }
        const { data: gone, error: e } = await sb.storage.from(bucket).remove([p]);
        if (e) throw new Error(e.message);
        if (gone?.length) stat(area, 'borrados_de_supabase', gone.length);
      } catch (e) {
        stat(area, 'errores');
        log(`ERROR borrando ${area} ${p}: ${e.message}`);
      }
    });
    n += paths.length;
    log(`... limpieza ${area}: ${n} rutas revisadas`);
  }
}

// ---------------------------------------------------------------- main
log(`Inicio · dry-run=${DRY} delete=${DELETE} delete-only=${DELETE_ONLY} only=${[...ONLY]} limit=${LIMIT} concurrency=${CONC} bucketR2=${BUCKET_R2}`);

const AREAS = {
  chat: {
    area: 'chat',
    table: 'chat_messages',
    column: 'attachment_path',
    mimeColumn: 'attachment_mime',
    bucket: 'chat-files',
    prefix: '',
    skipSql: '%/stickers/%',
    // la misma ruta puede estar en un ticket o en el registro de mensajes borrados
    extraUpdates: [
      { table: 'ticket_attachments', column: 'path' },
      { table: 'chat_message_deletions', column: 'attachment_path' },
    ],
  },
  tickets: { area: 'tickets', table: 'ticket_attachments', column: 'path', bucket: 'chat-files', prefix: '', skipSql: '%/stickers/%' },
  wa: { area: 'wa', table: 'wa_messages', column: 'media_path', mimeColumn: 'media_mime', bucket: 'whatsapp-media', prefix: 'wa/' },
};

// Comprobación: con la anon/publishable key RLS devuelve 0 filas sin error.
{
  const { count, error } = await sb.from('chat_messages').select('id', { count: 'exact', head: true });
  if (error || !count) {
    log(`FALLO: no se pueden leer filas de chat_messages (${error?.message || 'count=0'}). ` +
      'Revisa que SUPABASE_SERVICE_ROLE_KEY sea la clave service_role / secret (no la anon ni la publishable) ' +
      'y que SUPABASE_URL sea https://kpddxibbgotohyaofeuq.supabase.co');
    process.exit(1);
  }
  log(`Conexión OK · chat_messages visibles: ${count}`);
}

try {
  for (const name of ['chat', 'tickets', 'wa']) {
    if (!ONLY.has(name)) continue;
    if (DELETE_ONLY) {
      await deleteOnly(AREAS[name]);
    } else {
      await runTable(AREAS[name]);
    }
  }
} catch (e) {
  log(`FALLO GENERAL: ${e.message}`);
  process.exitCode = 1;
}
log(`Resumen: ${JSON.stringify(stats)}`);
log('Fin');
