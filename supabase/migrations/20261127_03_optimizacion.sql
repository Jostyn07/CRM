-- Ruta: supabase/migrations/20261127_03_optimizacion.sql
-- Fase 3: optimización de base de datos (proyecto kpddxibbgotohyaofeuq).
-- NO ejecutar sin revisión. Revertir con 20261127_03_optimizacion_revert.sql
--
-- Contenido (en este orden):
--   A. leads: leads_select + leads_select_trash -> una sola política (multiple_permissive_policies)
--   B. RLS initplan: auth.uid() -> (select auth.uid()) en 35 políticas (public + storage.objects)
--   C. Índices duplicados (3 avisos del advisor, 4 índices)
--   D. wa_my_conversations reescrita (+ 2 índices de apoyo)
--   E. filter_leads sin lead_is_client por fila (+ helper lead_client_values)
--   F. clients_list: sin EXISTS correlacionado sobre CTE (semi-joins hasheados)
--   G. Índices para claves foráneas sin índice cubriente (82)
--
-- IMPORTANTE (índices): el SQL editor de Supabase ejecuta el script en UNA transacción,
-- donde CREATE INDEX CONCURRENTLY NO funciona. Este archivo usa CREATE INDEX normal
-- (bloquea escrituras de la tabla unos segundos; las tablas son pequeñas: leads 3k, wa_messages 46k).
-- Para producción con tráfico usa 20261127_03_optimizacion_indices_concurrently.sql,
-- sentencia por sentencia y fuera de transacción (psql -f, o el SQL editor con UNA sola sentencia por ejecución).

BEGIN;

-- ============================================================
-- A. leads: unir las dos políticas SELECT (misma semántica)
--    activo -> leads.view ; en papelera -> leads.delete
-- ============================================================
DROP POLICY IF EXISTS leads_select_trash ON public.leads;
DROP POLICY IF EXISTS leads_select ON public.leads;
CREATE POLICY leads_select ON public.leads AS PERMISSIVE FOR SELECT TO authenticated
  USING (
    (deleted_at IS NULL     AND can_access('leads.view'::text,   organization_id, branch_id, assigned_user_id))
    OR
    (deleted_at IS NOT NULL AND can_access('leads.delete'::text, organization_id, branch_id, assigned_user_id))
  );

-- ============================================================
-- B. RLS initplan: envolver auth.uid() en (select auth.uid())
--    ALTER POLICY conserva roles y cmd; solo cambia USING / WITH CHECK.
--    Idempotente: ignora lo que ya está envuelto.
--    Nota: storage.objects pertenece a supabase_storage_admin; en Supabase el rol postgres
--    puede alterar sus políticas desde el SQL editor. Si fallara, ejecutar esas 4 con ese rol.
-- ============================================================
DO $$
DECLARE
  r record;
  v_wrap constant text := '\(\s*select\s+auth\.uid\(\)(\s+as\s+uid)?\s*\)';
  v_q text; v_c text; v_sql text;
BEGIN
  FOR r IN
    SELECT p.schemaname, p.tablename, p.policyname, p.qual, p.with_check
      FROM pg_policies p
     WHERE (p.schemaname, p.tablename, p.policyname) IN (VALUES
       ('public','ai_user_limits','ai_user_limits_select'),('public','chat_deleted_files','chat_deleted_files_own'),('public','chat_messages','chat_messages_update'),('public','chat_reactions','chat_reactions_delete'),('public','chat_reactions','chat_reactions_insert'),('public','chat_stickers','chat_stickers_delete'),('public','chat_stickers','chat_stickers_insert'),('public','chat_stickers','chat_stickers_select'),('public','lead_activities','lead_activities_update'),('public','lead_imports','lead_imports_select'),('public','minute_ledger','minute_ledger_select'),('public','notifications','notifications_select'),('public','platform_admins','platform_admins_select_self'),('public','platform_support_sessions','support_sessions_select'),('public','profiles','profiles_select'),('public','profiles','profiles_update'),('public','task_comments','task_comments_update'),('public','tasks','tasks_select'),('public','tasks','tasks_update'),('public','user_branches','user_branches_delete'),('public','user_branches','user_branches_insert'),('public','user_branches','user_branches_update'),('public','user_goals','user_goals_delete'),('public','user_goals','user_goals_insert'),('public','user_goals','user_goals_select'),('public','user_goals','user_goals_update'),('public','user_minutes','user_minutes_select'),('public','user_permissions','user_permissions_select'),('public','user_preferences','user_prefs_select'),('public','wa_channel_users','wa_channel_users_select'),('public','wa_conversation_reads','wa_reads_select'),('storage','objects','chat_files_delete_removed'),('storage','objects','profile_media_delete'),('storage','objects','profile_media_insert'),('storage','objects','profile_media_update'))
  LOOP
    IF COALESCE(regexp_replace(r.qual, v_wrap, '', 'gi'), '') !~ 'auth\.uid\(\)'
       AND COALESCE(regexp_replace(r.with_check, v_wrap, '', 'gi'), '') !~ 'auth\.uid\(\)' THEN
      CONTINUE;  -- ya optimizada
    END IF;
    v_q := CASE WHEN r.qual IS NULL THEN NULL
           ELSE replace(regexp_replace(r.qual, v_wrap, 'auth.uid()', 'gi'), 'auth.uid()', '(select auth.uid())') END;
    v_c := CASE WHEN r.with_check IS NULL THEN NULL
           ELSE replace(regexp_replace(r.with_check, v_wrap, 'auth.uid()', 'gi'), 'auth.uid()', '(select auth.uid())') END;
    v_sql := format('ALTER POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename)
          || CASE WHEN v_q IS NOT NULL THEN ' USING (' || v_q || ')' ELSE '' END
          || CASE WHEN v_c IS NOT NULL THEN ' WITH CHECK (' || v_c || ')' ELSE '' END;
    EXECUTE v_sql;
  END LOOP;
END $$;

-- ============================================================
-- C. Índices duplicados
--    audit_logs: idx_audit_logs_org_created == idx_audit_logs_org_time
--    calls:      idx_calls_user_initiated == idx_calls_user_time
--    leads:      idx_leads_email_norm == idx_leads_org_email_norm == leads_org_email_unique (único; se conserva)
-- ============================================================
DROP INDEX IF EXISTS public.idx_audit_logs_org_time;
DROP INDEX IF EXISTS public.idx_calls_user_time;
DROP INDEX IF EXISTS public.idx_leads_email_norm;
DROP INDEX IF EXISTS public.idx_leads_org_email_norm;

-- ============================================================
-- D. wa_my_conversations
--    Antes: calculaba la visibilidad de TODAS las conversaciones (can_access por fila vía
--    wa_visible_conversations), semi-join, ordenaba todo y luego LIMIT.
--    Ahora: recorre por last_message_at desc (índice) y se detiene al llegar al límite;
--    atajo cuando el alcance 'whatsapp.view' es 'organization' (can_access sería true);
--    auth.uid()/org/alcance se resuelven una sola vez.
--    Misma firma, columnas y orden. wa_visible_conversations NO se modifica.
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_wa_conv_org_last_nl
  ON public.wa_conversations (organization_id, last_message_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_wa_conv_channel_last_nl
  ON public.wa_conversations (channel_id, last_message_at DESC NULLS LAST);

CREATE OR REPLACE FUNCTION public.wa_my_conversations(p_channel uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 200)
 RETURNS TABLE(id uuid, channel_id uuid, branch_id uuid, chat_id text, lead_id uuid, contact_name text, lead_name text, assigned_user_id uuid, last_message_at timestamp with time zone, last_message_preview text, last_direction text, unread bigint, read_later boolean, needs_reply boolean, no_reply_at timestamp with time zone, no_reply_by uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH me AS MATERIALIZED (
    SELECT public.my_org_id() AS org, auth.uid() AS uid, public.permission_scope('whatsapp.view') AS scope
  ),
  ch AS MATERIALIZED (                      -- canales utilizables (pocos)
    SELECT c.id
    FROM public.wa_channels c, me
    WHERE c.organization_id = me.org
      AND (p_channel IS NULL OR c.id = p_channel)
      AND public.wa_can_use_channel(c.id)
  ),
  top AS (                                  -- visibles + orden + LIMIT en un solo recorrido
    SELECT cv.id, cv.channel_id, cv.branch_id, cv.chat_id, cv.lead_id, cv.contact_name,
           cv.last_message_at, cv.last_message_preview, cv.last_direction, cv.no_reply_at, cv.no_reply_by,
           l.first_name, l.last_name, l.assigned_user_id AS lead_assigned
    FROM public.wa_conversations cv
    CROSS JOIN me
    LEFT JOIN public.leads l ON l.id = cv.lead_id
    WHERE cv.organization_id = me.org
      AND cv.channel_id IN (SELECT ch.id FROM ch)
      AND (me.scope = 'organization'
           OR public.can_access('whatsapp.view', cv.organization_id, cv.branch_id, l.assigned_user_id))
    ORDER BY cv.last_message_at DESC NULLS LAST
    LIMIT least(greatest(p_limit, 1), 500)
  )
  SELECT t.id, t.channel_id, t.branch_id, t.chat_id, t.lead_id, t.contact_name,
         trim(t.first_name || ' ' || COALESCE(t.last_name, '')), t.lead_assigned,
         t.last_message_at, t.last_message_preview, t.last_direction,
         (SELECT count(*) FROM (
            SELECT 1 FROM public.wa_messages m
            WHERE m.conversation_id = t.id AND m.direction = 'in'
              AND m.created_at > COALESCE(r.last_read_at, '-infinity')
            LIMIT 100) x),
         COALESCE(r.read_later, false),
         (t.last_direction = 'in' AND (t.no_reply_at IS NULL OR t.no_reply_at < t.last_message_at)),
         CASE WHEN t.no_reply_at >= t.last_message_at THEN t.no_reply_at END,
         CASE WHEN t.no_reply_at >= t.last_message_at THEN t.no_reply_by END
  FROM top t
  CROSS JOIN me
  LEFT JOIN public.wa_conversation_reads r ON r.conversation_id = t.id AND r.user_id = me.uid
  ORDER BY t.last_message_at DESC NULLS LAST;
$function$;

-- ============================================================
-- E. filter_leads
--    Antes: lead_is_client(org, phone, email) por cada lead (función SECURITY DEFINER por fila).
--    Ahora: helper lead_client_values() devuelve (org, valor) de client_contacts UNA vez y se usa
--    como subconsulta hasheada. Semántica idéntica (teléfono/correo nulos no coinciden).
--    El helper es SECURITY DEFINER porque client_contacts tiene RLS sin políticas para authenticated
--    (igual que lead_is_client); solo devuelve datos de la org del usuario (+ orgs de modo soporte).
--    filter_leads sigue siendo SQL simple (inlinable) y SIN security definer: la RLS de leads aplica.
-- ============================================================
CREATE OR REPLACE FUNCTION public.lead_client_values()
 RETURNS TABLE(organization_id uuid, value text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  PERFORM public._authz_ready();
  RETURN QUERY
  SELECT cc.organization_id, cc.value
    FROM public.client_contacts cc
   WHERE cc.organization_id = nullif(current_setting('app.authz_org', true), '')::uuid
      OR cc.organization_id::text = ANY (string_to_array(nullif(current_setting('app.authz_support', true), ''), ','));
END;
$function$;
REVOKE ALL ON FUNCTION public.lead_client_values() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lead_client_values() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.filter_leads(f jsonb)
 RETURNS SETOF leads
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  SELECT l.* FROM public.leads l
  WHERE l.deleted_at IS NULL
    AND (COALESCE((f->>'include_clients')::boolean, false)
         OR NOT (
              COALESCE((l.organization_id, l.phone_normalized) IN (SELECT v.organization_id, v.value FROM public.lead_client_values() v), false)
           OR COALESCE((l.organization_id, l.email_normalized) IN (SELECT v.organization_id, v.value FROM public.lead_client_values() v), false)))
    AND (nullif(f->>'search', '') IS NULL
         OR l.search_text LIKE '%' || lower(trim(f->>'search')) || '%'
         OR l.phone_normalized LIKE '%' || regexp_replace(f->>'search', '\D', '', 'g') || '%'
            AND length(regexp_replace(f->>'search', '\D', '', 'g')) >= 4)
    AND (f->'status_ids' IS NULL OR l.status_id = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'status_ids'))::uuid[]))
    AND (f->'source_ids' IS NULL OR l.source_id = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'source_ids'))::uuid[]))
    AND (f->'branch_ids' IS NULL OR l.branch_id = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'branch_ids'))::uuid[]))
    AND (f->'assigned_user_ids' IS NULL
         OR l.assigned_user_id = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'assigned_user_ids'))::uuid[]))
    AND (COALESCE((f->>'unassigned')::boolean, false) = false OR l.assigned_user_id IS NULL)
    AND (f->'tag_ids' IS NULL OR EXISTS (
         SELECT 1 FROM public.lead_tags lt WHERE lt.lead_id = l.id
           AND lt.tag_id = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'tag_ids'))::uuid[])))
    AND (nullif(f->>'created_from', '') IS NULL OR l.created_at >= (f->>'created_from')::timestamptz)
    AND (nullif(f->>'created_to', '')   IS NULL OR l.created_at <  (f->>'created_to')::timestamptz)
    AND (f->'custom' IS NULL OR l.custom_data @> (f->'custom'));
$function$;

-- ============================================================
-- F. clients_list
--    Cambios (misma firma/salida):
--      * my_leads: atajo si el alcance leads.view es 'organization' (evita can_access por lead).
--      * lc_ids / via_chat como conjuntos de client_id usados con IN (subplan hasheado) en vez de
--        EXISTS correlacionado contra una CTE materializada (rescaneo por cada cliente: ~15k x ~3k filas).
--      * lead_contacts se mantiene solo para el array lead_ids de la página.
-- ============================================================
CREATE OR REPLACE FUNCTION public.clients_list(p_search text DEFAULT NULL::text, p_filter text DEFAULT 'all'::text, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_archived boolean DEFAULT false, p_portal text DEFAULT NULL::text)
 RETURNS TABLE(id uuid, full_name text, phones text[], email text, operator_name text, archived boolean, policies_count integer, active_policy text, dependents_count integer, external_updated_at timestamp with time zone, lead_ids uuid[], shared_phone_count integer, portal text, branch_id uuid, total bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_org     uuid := public.my_org_id();
  v_scope   text := public.permission_scope('clients.view');
  v_lscope  text := public.permission_scope('leads.view');
  v_portals text[] := '{}';
  v_branches uuid[] := '{}';
  v_q       text := lower(trim(COALESCE(p_search, '')));
  v_digits  text;
  v_pkey    text := CASE WHEN nullif(p_portal, '') IS NULL OR p_portal = '__none__' THEN NULL ELSE public.clients_portal_key(p_portal) END;
  v_limit   int := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
  v_offset  int := GREATEST(COALESCE(p_offset, 0), 0);
BEGIN
  IF v_scope IS NULL THEN
    RAISE EXCEPTION 'No tienes permiso para ver clientes' USING ERRCODE = '42501';
  END IF;
  v_digits := regexp_replace(v_q, '\D', '', 'g');
  IF v_scope = 'branch' THEN
    v_portals := COALESCE(public.my_client_portals(), '{}');
    IF cardinality(v_portals) = 0 THEN v_branches := COALESCE(public.my_branch_ids(), '{}'); END IF;
  END IF;

  RETURN QUERY
  WITH my_leads AS MATERIALIZED (           -- leads que puedo ver (una sola vez)
    SELECT l.id, l.phone_normalized, l.email_normalized
      FROM public.leads l
     WHERE l.organization_id = v_org AND l.deleted_at IS NULL
       AND (v_lscope = 'organization'
            OR public.can_access('leads.view', l.organization_id, l.branch_id, l.assigned_user_id))
  ),
  lead_contacts AS MATERIALIZED (           -- cliente -> lead visible, por teléfono o correo
    SELECT cc.client_id, ml.id AS lead_id
      FROM my_leads ml
      JOIN public.client_contacts cc ON cc.organization_id = v_org AND cc.value = ml.phone_normalized
    UNION
    SELECT cc.client_id, ml.id
      FROM my_leads ml
      JOIN public.client_contacts cc ON cc.organization_id = v_org AND cc.value = ml.email_normalized
     WHERE ml.email_normalized IS NOT NULL
  ),
  lc_ids AS MATERIALIZED (                  -- clientes con al menos un lead visible
    SELECT DISTINCT lc.client_id FROM lead_contacts lc
  ),
  via_chat AS MATERIALIZED (                -- clientes con un chat de WhatsApp que puedo ver
    SELECT DISTINCT cc.client_id
      FROM public.wa_conversations cv
      JOIN public.client_contacts cc ON cc.organization_id = v_org AND cc.value = '+' || cv.chat_id
     WHERE v_scope <> 'organization'
       AND cv.organization_id = v_org
       AND cv.id IN (SELECT w.id FROM public.wa_visible_conversations(NULL) w)
  ),
  base AS (
    SELECT c.*
      FROM public.clients c
     WHERE c.organization_id = v_org
       AND (p_archived OR NOT c.archived)
       AND (nullif(p_portal, '') IS NULL
            OR (p_portal = '__none__' AND c.portal_key IS NULL)
            OR c.portal_key = v_pkey)
       AND (v_q = '' OR c.search_text LIKE '%' || v_q || '%'
            OR (length(v_digits) >= 4 AND array_to_string(c.phones, ' ') LIKE '%' || v_digits || '%'))
       AND (v_scope = 'organization'
            OR (cardinality(v_portals) > 0 AND c.portal_key = ANY (v_portals))
            OR (cardinality(v_portals) = 0 AND c.branch_id IS NOT NULL AND c.branch_id = ANY (v_branches))
            OR c.id IN (SELECT i.client_id FROM lc_ids i)
            OR c.id IN (SELECT vc.client_id FROM via_chat vc))
  ),
  filtered AS (
    SELECT b.* FROM base b
     WHERE p_filter IS NULL OR p_filter = 'all'
        OR (p_filter = 'in_leads'     AND b.id IN (SELECT i.client_id FROM lc_ids i))
        OR (p_filter = 'not_in_leads' AND b.id NOT IN (SELECT i.client_id FROM lc_ids i))
        OR (p_filter = 'shared_phone' AND EXISTS (
              SELECT 1 FROM public.client_contacts a
                JOIN public.client_contacts o ON o.organization_id = a.organization_id AND o.value = a.value AND o.client_id <> a.client_id
               WHERE a.organization_id = v_org AND a.client_id = b.id AND a.value = ANY (b.phones)))
  ),
  page AS (
    SELECT f.*, count(*) OVER () AS n_total
      FROM filtered f
     ORDER BY f.full_name, f.id
     LIMIT v_limit OFFSET v_offset
  )
  SELECT p.id, p.full_name, p.phones, p.email, p.operator_name, p.archived,
         jsonb_array_length(p.policies),
         (SELECT concat_ws(' · ', x->>'compania', x->>'plan', COALESCE(x->>'estado_compania', x->>'estado_mercado', x->>'estado'))
            FROM jsonb_array_elements(p.policies) x
           ORDER BY COALESCE(x->>'fecha_efectividad', x->>'fecha_inicial_cobertura') DESC NULLS LAST LIMIT 1),
         jsonb_array_length(p.dependents), p.external_updated_at,
         ARRAY(SELECT lc.lead_id FROM lead_contacts lc WHERE lc.client_id = p.id),
         (SELECT count(DISTINCT o.client_id)::int
            FROM public.client_contacts a
            JOIN public.client_contacts o ON o.organization_id = a.organization_id AND o.value = a.value AND o.client_id <> a.client_id
           WHERE a.organization_id = v_org AND a.client_id = p.id AND a.value = ANY (p.phones)),
         p.portal, p.branch_id, p.n_total
    FROM page p
   ORDER BY p.full_name, p.id;
END;
$function$;

-- ============================================================
-- G. Claves foráneas sin índice cubriente (82). Versión no concurrente.
--    Los FK compuestos (x, organization_id) cuyo x ya tiene índice rinden bien en la práctica;
--    se crean igualmente para limpiar el advisor. Si preocupa el costo de escritura, omite los
--    compuestos de tablas muy escritas (wa_messages, lead_activities, calls).
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_ai_user_limits_group_id_organization_id ON public.ai_user_limits (group_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_automation_rules_branch_id_organization_id ON public.automation_rules (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_automation_rules_organization_id ON public.automation_rules (organization_id);
CREATE INDEX IF NOT EXISTS idx_automation_runs_rule_id_organization_id ON public.automation_runs (rule_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_call_recordings_call_id_organization_id ON public.call_recordings (call_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_call_transcripts_call_id_organization_id ON public.call_transcripts (call_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_calls_branch_id_organization_id ON public.calls (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_calls_from_number_id_organization_id ON public.calls (from_number_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_calls_lead_id_organization_id ON public.calls (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_calls_user_id_organization_id ON public.calls (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_members_conversation_id_organization_id ON public.chat_members (conversation_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_members_user_id_organization_id ON public.chat_members (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation_id_organization_id ON public.chat_messages (conversation_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_forwarded_from ON public.chat_messages (forwarded_from);
CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to_id ON public.chat_messages (reply_to_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_sender_id_organization_id ON public.chat_messages (sender_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_pinned_messages_message_id ON public.chat_pinned_messages (message_id);
CREATE INDEX IF NOT EXISTS idx_chat_pinned_messages_pinned_by ON public.chat_pinned_messages (pinned_by);
CREATE INDEX IF NOT EXISTS idx_chat_reactions_user_id_organization_id ON public.chat_reactions (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_stickers_user_id_organization_id ON public.chat_stickers (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_chat_ticket_scan_ticket_id ON public.chat_ticket_scan (ticket_id);
CREATE INDEX IF NOT EXISTS idx_client_operator_map_user_id ON public.client_operator_map (user_id);
CREATE INDEX IF NOT EXISTS idx_client_policy_secrets_client_id_organization_id ON public.client_policy_secrets (client_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_client_portals_branch_id_organization_id ON public.client_portals (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_funnel_stages_funnel_id_organization_id ON public.funnel_stages (funnel_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_lead_activities_lead_id_organization_id ON public.lead_activities (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_lead_ai_profiles_lead_id_organization_id ON public.lead_ai_profiles (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_lead_import_rows_import_id_organization_id ON public.lead_import_rows (import_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_lead_imports_branch_id_organization_id ON public.lead_imports (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_lead_tags_lead_id_organization_id ON public.lead_tags (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_lead_tags_tag_id_organization_id ON public.lead_tags (tag_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_leads_assigned_user_id_organization_id ON public.leads (assigned_user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_leads_branch_id_organization_id ON public.leads (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_leads_organization_id ON public.leads (organization_id);
CREATE INDEX IF NOT EXISTS idx_leads_source_id_organization_id ON public.leads (source_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_leads_status_id_organization_id ON public.leads (status_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_opportunities_assigned_user_id_organization_id ON public.opportunities (assigned_user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_opportunities_funnel_id_organization_id ON public.opportunities (funnel_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_opportunities_lead_id_organization_id ON public.opportunities (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_opportunities_lost_reason_id_organization_id ON public.opportunities (lost_reason_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_opportunity_stage_history_opportunity_id_organization_id ON public.opportunity_stage_history (opportunity_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_phone_numbers_branch_id_organization_id ON public.phone_numbers (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_platform_support_sessions_platform_user_id ON public.platform_support_sessions (platform_user_id);
CREATE INDEX IF NOT EXISTS idx_role_permissions_role_id_organization_id ON public.role_permissions (role_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_sso_tickets_client_id ON public.sso_tickets (client_id);
CREATE INDEX IF NOT EXISTS idx_task_comments_task_id_organization_id ON public.task_comments (task_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_task_comments_user_id_organization_id ON public.task_comments (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_task_history_task_id_organization_id ON public.task_history (task_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_task_links_organization_id ON public.task_links (organization_id);
CREATE INDEX IF NOT EXISTS idx_task_sync_events_organization_id ON public.task_sync_events (organization_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_to_organization_id ON public.tasks (assigned_to, organization_id);
CREATE INDEX IF NOT EXISTS idx_tasks_completed_by_organization_id ON public.tasks (completed_by, organization_id);
CREATE INDEX IF NOT EXISTS idx_tasks_created_by_organization_id ON public.tasks (created_by, organization_id);
CREATE INDEX IF NOT EXISTS idx_tasks_lead_id_organization_id ON public.tasks (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_tasks_opportunity_id_organization_id ON public.tasks (opportunity_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_ticket_attachments_uploaded_by ON public.ticket_attachments (uploaded_by);
CREATE INDEX IF NOT EXISTS idx_ticket_comments_user_id ON public.ticket_comments (user_id);
CREATE INDEX IF NOT EXISTS idx_ticket_events_user_id ON public.ticket_events (user_id);
CREATE INDEX IF NOT EXISTS idx_ticket_inbox_organization_id ON public.ticket_inbox (organization_id);
CREATE INDEX IF NOT EXISTS idx_ticket_inbox_ticket_id ON public.ticket_inbox (ticket_id);
CREATE INDEX IF NOT EXISTS idx_ticket_occurrences_reported_by ON public.ticket_occurrences (reported_by);
CREATE INDEX IF NOT EXISTS idx_ticket_settings_default_assignee ON public.ticket_settings (default_assignee);
CREATE INDEX IF NOT EXISTS idx_ticket_settings_monitor_user ON public.ticket_settings (monitor_user);
CREATE INDEX IF NOT EXISTS idx_tickets_approved_by ON public.tickets (approved_by);
CREATE INDEX IF NOT EXISTS idx_tickets_assigned_to ON public.tickets (assigned_to);
CREATE INDEX IF NOT EXISTS idx_tickets_closed_by ON public.tickets (closed_by);
CREATE INDEX IF NOT EXISTS idx_tickets_created_by ON public.tickets (created_by);
CREATE INDEX IF NOT EXISTS idx_tickets_merged_into ON public.tickets (merged_into);
CREATE INDEX IF NOT EXISTS idx_tickets_resolved_by ON public.tickets (resolved_by);
CREATE INDEX IF NOT EXISTS idx_user_branches_branch_id_organization_id ON public.user_branches (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_user_goals_user_id_organization_id ON public.user_goals (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_user_minutes_user_id_organization_id ON public.user_minutes (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_user_portals_user_id_organization_id ON public.user_portals (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_role_id_organization_id ON public.user_roles (role_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_channel_users_channel_id_organization_id ON public.wa_channel_users (channel_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_channel_users_user_id_organization_id ON public.wa_channel_users (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_channels_branch_id_organization_id ON public.wa_channels (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_conversations_branch_id_organization_id ON public.wa_conversations (branch_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_conversations_channel_id_organization_id ON public.wa_conversations (channel_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_conversations_lead_id_organization_id ON public.wa_conversations (lead_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_wa_messages_conversation_id_organization_id ON public.wa_messages (conversation_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_rule_id_organization_id ON public.webhook_deliveries (rule_id, organization_id);

COMMIT;

ANALYZE public.wa_conversations;
ANALYZE public.leads;
