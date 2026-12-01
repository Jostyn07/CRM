-- Ruta: supabase/migrations/20261127_04_espacio.sql
-- Fase 4 · Espacio en la base de datos y archivos en Cloudflare R2.
-- NO se ejecuta solo: el usuario lo revisa y lo aplica.
--
-- Qué hace
--  1. chat_delete_group: ahora también devuelve y registra en chat_deleted_files
--     las rutas "r2:<org>/<chat>/..." (antes solo las de Supabase y las de R2
--     quedaban huérfanas). El front ya las manda a la Edge Function chat-files
--     (action "delete"), que las borra de R2.
--  2. Retención de user_activity: 90 días, job diario que borra por lotes.
--     Reemplaza al job mensual "purge-user-activity" (12 meses).
--  3. Elimina los índices sin uso de user_activity (idx_user_activity_org_time
--     167 MB e idx_user_activity_entity 3 MB) y deja el resto.
--  4. Retención de cron.job_run_details: 7 días, job diario.
--  5. Lista de índices sin uso en otras tablas, COMENTADA para que decidas.
--
-- Nota: borrar filas no devuelve espacio al disco. Tras la primera purga, el
-- espacio queda reutilizable por la misma tabla; para devolverlo al sistema
-- ver el bloque "Recuperar espacio" al final (opcional, bloquea la tabla).

-- =====================================================================
-- 1. chat_delete_group con rutas de R2
-- =====================================================================
CREATE OR REPLACE FUNCTION public.chat_delete_group(p_conversation uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_org   uuid := public.my_org_id();
  v_title text;
  v_paths text[];
  v_msgs  bigint;
BEGIN
  SELECT title INTO v_title FROM public.chat_conversations
   WHERE id = p_conversation AND kind = 'group' AND organization_id = v_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Grupo no encontrado' USING ERRCODE = 'P0002';
  END IF;
  IF public.chat_is_system_group(p_conversation) THEN
    RAISE EXCEPTION 'Este grupo es automático (organización o sucursal) y no se puede eliminar' USING ERRCODE = '42501';
  END IF;
  IF NOT public.chat_is_group_admin(p_conversation) THEN
    RAISE EXCEPTION 'Solo un administrador del grupo puede eliminarlo' USING ERRCODE = '42501';
  END IF;

  -- Archivos del grupo (su carpeta) en Supabase ("org/chat/...") y en R2
  -- ("r2:org/chat/..."), menos los que están adjuntos a tickets
  SELECT COALESCE(array_agg(DISTINCT m.attachment_path), '{}')
    INTO v_paths
    FROM public.chat_messages m
   WHERE m.conversation_id = p_conversation
     AND m.attachment_path IS NOT NULL
     AND (   m.attachment_path LIKE v_org::text || '/' || p_conversation::text || '/%'
          OR m.attachment_path LIKE 'r2:' || v_org::text || '/' || p_conversation::text || '/%')
     AND NOT EXISTS (SELECT 1 FROM public.ticket_attachments t WHERE t.path = m.attachment_path);
  SELECT count(*) INTO v_msgs FROM public.chat_messages WHERE conversation_id = p_conversation;

  INSERT INTO public.chat_deleted_files (path, organization_id, deleted_by)
  SELECT x, v_org, auth.uid() FROM unnest(v_paths) AS x
  ON CONFLICT (path) DO UPDATE SET deleted_by = EXCLUDED.deleted_by, created_at = now();

  -- Las citas a mensajes de este grupo desde otros chats quedan sin referencia
  DELETE FROM public.chat_conversations WHERE id = p_conversation;

  INSERT INTO public.audit_logs (organization_id, actor_user_id, action, entity_type, entity_id, metadata)
  VALUES (v_org, auth.uid(), 'chat_group_deleted', 'chat_conversations', p_conversation,
          jsonb_build_object('title', v_title, 'messages', v_msgs, 'files', cardinality(v_paths)));

  RETURN v_paths;
END;
$function$;

-- =====================================================================
-- 2. Retención de user_activity: 90 días, por lotes, diario
-- =====================================================================
-- Borra los más antiguos primero (ORDER BY id usa la llave primaria; user_activity
-- no tiene índice solo por fecha). Hasta p_max_batches lotes por ejecución.
CREATE OR REPLACE FUNCTION public.purge_user_activity_batched(
  p_days int DEFAULT 90, p_batch int DEFAULT 20000, p_max_batches int DEFAULT 50)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_cut   timestamptz := now() - make_interval(days => GREATEST(p_days, 30));
  v_total bigint := 0;
  v_n     bigint;
  i       int;
BEGIN
  -- Mismo permiso que usa purge_user_activity para saltar la protección de borrado
  PERFORM set_config('app.retention_purge', 'on', true);
  FOR i IN 1..p_max_batches LOOP
    DELETE FROM public.user_activity
     WHERE ctid = ANY (ARRAY(
       SELECT ctid FROM public.user_activity
        WHERE occurred_at < v_cut
        ORDER BY id
        LIMIT p_batch));
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_total := v_total + v_n;
    EXIT WHEN v_n < p_batch;
  END LOOP;
  PERFORM set_config('app.retention_purge', 'off', true);

  IF v_total > 0 THEN
    INSERT INTO public.audit_logs (action, entity_type, metadata)
    VALUES ('retention_purge', 'user_activity',
            jsonb_build_object('older_than', p_days || ' days', 'deleted', v_total));
  END IF;
  RETURN v_total;
END;
$function$;
REVOKE ALL ON FUNCTION public.purge_user_activity_batched(int, int, int) FROM PUBLIC, anon, authenticated;

-- Quita el job mensual de 12 meses y programa el diario de 90 días (03:20 UTC)
SELECT cron.unschedule('purge-user-activity')
 WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'purge-user-activity');
SELECT cron.schedule('purge-user-activity-90d', '20 3 * * *',
  $$ SELECT public.purge_user_activity_batched(90, 20000, 50); $$);

-- Índices de user_activity sin uso (idx_scan = 0). Se conservan:
-- user_activity_pkey, idx_user_activity_user_time y idx_user_activity_session.
DROP INDEX IF EXISTS public.idx_user_activity_org_time;   -- 167 MB
DROP INDEX IF EXISTS public.idx_user_activity_entity;     -- 3 MB

-- =====================================================================
-- 3. Retención de cron.job_run_details: 7 días, diario (03:40 UTC)
-- =====================================================================
SELECT cron.schedule('purge-cron-history', '40 3 * * *',
  $$ DELETE FROM cron.job_run_details WHERE end_time < now() - interval '7 days'; $$);

-- =====================================================================
-- 4. Índices sin uso (idx_scan = 0, no PK ni únicos) — COMENTADOS, decide tú
-- =====================================================================
-- Medido en la base de producción el 2026-11-27. Ojo: idx_scan se reinicia con
-- un reinicio de estadísticas y no ve consultas que ocurren pocas veces al mes
-- (cierres, reportes). En tablas pequeñas (16-64 kB) no ahorran espacio y
-- pueden servir cuando la tabla crezca: solo se listan los que pesan > 500 kB.
-- NO incluidos: idx_chat_message_reads_conv (lo decide otra fase) ni los de los
-- esquemas auth y storage (los gestiona Supabase).
-- Antes de borrar uno, vuelve a revisar:
--   SELECT relname, indexrelname, idx_scan FROM pg_stat_user_indexes WHERE idx_scan = 0;
--
-- DROP INDEX IF EXISTS public.idx_wa_events_time;            -- 2,7 MB
-- DROP INDEX IF EXISTS public.idx_chat_conversations_org_last; -- 2,5 MB
-- DROP INDEX IF EXISTS public.idx_wa_conv_org_last;          -- 2,0 MB
-- DROP INDEX IF EXISTS public.idx_leads_org_activity;        -- 1,7 MB
-- DROP INDEX IF EXISTS public.idx_wa_conv_channel_last;      -- 1,7 MB
-- DROP INDEX IF EXISTS public.idx_clients_phones;            -- 1,5 MB
-- DROP INDEX IF EXISTS public.idx_audit_logs_org_created;    -- 1,3 MB (duplica idx_audit_logs_org_time)
-- DROP INDEX IF EXISTS public.idx_audit_logs_org_time;       -- 1,3 MB (elegir UNO de los dos, no ambos)
-- DROP INDEX IF EXISTS public.idx_clients_email;             -- 1,3 MB
-- DROP INDEX IF EXISTS public.idx_leads_search_trgm;         -- 1,0 MB (búsqueda; revisar antes)
-- DROP INDEX IF EXISTS public.idx_audit_logs_entity;         -- 0,5 MB

-- =====================================================================
-- 5. Recuperar espacio (OPCIONAL, manual, fuera de horas de uso)
-- =====================================================================
-- Borrar filas deja espacio libre dentro de la tabla, pero el tamaño en disco
-- no baja. Después de la primera purga grande:
--   a) pg_repack (sin bloqueo largo; habilitar la extensión en Database > Extensions), o
--   b) VACUUM FULL public.user_activity;   -- bloquea la tabla mientras dura
--      (reescribe ~1,3 GB; hazlo en un momento sin tráfico y con espacio libre
--      suficiente: necesita lugar para la copia nueva)
-- Para cron.job_run_details:  VACUUM FULL cron.job_run_details;  (idem)

-- =====================================================================
-- REVERT
-- =====================================================================
-- SELECT cron.unschedule('purge-user-activity-90d');
-- SELECT cron.unschedule('purge-cron-history');
-- SELECT cron.schedule('purge-user-activity', '0 3 1 * *', $$ SELECT public.purge_user_activity(interval '12 months'); $$);
-- DROP FUNCTION IF EXISTS public.purge_user_activity_batched(int, int, int);
-- CREATE INDEX IF NOT EXISTS idx_user_activity_org_time ON public.user_activity (organization_id, occurred_at DESC);
-- CREATE INDEX IF NOT EXISTS idx_user_activity_entity ON public.user_activity (entity_type, entity_id) WHERE entity_id IS NOT NULL;
-- chat_delete_group: volver a la versión anterior (solo filtraba
--   m.attachment_path LIKE v_org::text || '/' || p_conversation::text || '/%',
--   sin la rama 'r2:'). Los datos borrados por la retención no se pueden recuperar.
