# Migración de archivos de Supabase Storage a Cloudflare R2

Script: `scripts/migrate-storage-to-r2.mjs` (se ejecuta en tu computador, nunca en el navegador).

## Antes de empezar
1. En Supabase → Edge Functions → Secrets deben existir `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (`crm`), más `APP_URL`/`ALLOWED_ORIGINS`.
2. El bucket de R2 necesita regla CORS (PUT, GET, HEAD) para el dominio de la app.
3. Despliega la Edge Function `chat-files` (`supabase/functions/chat-files/index.ts`) y el front.
4. Instala la dependencia sin tocar `package.json`: `npm install --no-save aws4fetch`.
5. Exporta las variables (la service role es secreta: no la pongas en `.env` versionado):

```bash
export SUPABASE_URL="https://kpddxibbgotohyaofeuq.supabase.co"
export SUPABASE_SERVICE_ROLE_KEY="..."
export R2_ACCOUNT_ID="..."  R2_ACCESS_KEY_ID="..."  R2_SECRET_ACCESS_KEY="..."  R2_BUCKET="crm"
```
(En PowerShell: `$env:SUPABASE_URL="..."`.)

## Pasos
1. Simulación (no descarga ni escribe): `node scripts/migrate-storage-to-r2.mjs --dry-run`
2. Prueba pequeña: `node scripts/migrate-storage-to-r2.mjs --only=chat --limit=20`
   y abre esos mensajes en la app para confirmar que se ven/descargan.
3. Migración completa (sin borrar nada de Supabase):
   `node scripts/migrate-storage-to-r2.mjs --concurrency=4`
   Se puede cortar con Ctrl+C y volver a lanzar: continúa donde quedó.
4. Cuando todo se vea bien unos días: `node scripts/migrate-storage-to-r2.mjs --delete-only`
   (borra de Supabase solo lo que tiene copia verificada en R2). Con `--delete` en el paso 3
   se borra cada archivo justo después de migrarlo.
5. Revisa el log (`scripts/migrate-r2-AAAA-MM-DD.log`) y la línea `Resumen`.
   `faltan_en_supabase` = el objeto ya no existía (fila huérfana); no se toca.

## Qué no migra
Stickers (`.../stickers/...`, pocos KB), `profile-media` (31 MB, público), `org-logos` y `call-recordings` (vacíos).

## Después
Los GB liberados en Supabase Storage se reflejan en la facturación al cabo de un tiempo.
Aplica `supabase/migrations/20261127_04_espacio.sql` para limpiar `user_activity`/`cron`.
