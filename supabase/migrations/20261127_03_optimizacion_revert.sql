-- Ruta: supabase/migrations/20261127_03_optimizacion_revert.sql
-- REVERSIÓN de 20261127_03_optimizacion.sql: restaura las definiciones originales
-- (capturadas con pg_get_functiondef / pg_policies / pg_indexes el 2026-11-27).
-- Se puede ejecutar completo o por secciones.

BEGIN;

-- ============================================================
-- 1. Funciones: definiciones ORIGINALES
-- ============================================================
CREATE OR REPLACE FUNCTION public.wa_my_conversations(p_channel uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 200)
 RETURNS TABLE(id uuid, channel_id uuid, branch_id uuid, chat_id text, lead_id uuid, contact_name text, lead_name text, assigned_user_id uuid, last_message_at timestamp with time zone, last_message_preview text, last_direction text, unread bigint, read_later boolean, needs_reply boolean, no_reply_at timestamp with time zone, no_reply_by uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH top AS (
    SELECT cv.*
    FROM public.wa_conversations cv
    WHERE cv.id IN (SELECT v.id FROM public.wa_visible_conversations(p_channel) v)
    ORDER BY cv.last_message_at DESC NULLS LAST
    LIMIT least(greatest(p_limit, 1), 500)
  )
  SELECT t.id, t.channel_id, t.branch_id, t.chat_id, t.lead_id, t.contact_name,
         trim(l.first_name || ' ' || COALESCE(l.last_name, '')), l.assigned_user_id,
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
  LEFT JOIN public.leads l ON l.id = t.lead_id
  LEFT JOIN public.wa_conversation_reads r ON r.conversation_id = t.id AND r.user_id = auth.uid()
  ORDER BY t.last_message_at DESC NULLS LAST;
$function$;

CREATE OR REPLACE FUNCTION public.filter_leads(f jsonb)
 RETURNS SETOF leads
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  SELECT l.* FROM public.leads l
  WHERE l.deleted_at IS NULL
    AND (COALESCE((f->>'include_clients')::boolean, false)
         OR NOT public.lead_is_client(l.organization_id, l.phone_normalized, l.email_normalized))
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

DROP FUNCTION IF EXISTS public.lead_client_values();

CREATE OR REPLACE FUNCTION public.clients_list(p_search text DEFAULT NULL::text, p_filter text DEFAULT 'all'::text, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_archived boolean DEFAULT false, p_portal text DEFAULT NULL::text)
 RETURNS TABLE(id uuid, full_name text, phones text[], email text, operator_name text, archived boolean, policies_count integer, active_policy text, dependents_count integer, external_updated_at timestamp with time zone, lead_ids uuid[], shared_phone_count integer, portal text, branch_id uuid, total bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_org     uuid := public.my_org_id();
  v_scope   text := public.permission_scope('clients.view');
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
       AND public.can_access('leads.view', l.organization_id, l.branch_id, l.assigned_user_id)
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
            OR EXISTS (SELECT 1 FROM lead_contacts lc WHERE lc.client_id = c.id)
            OR EXISTS (SELECT 1 FROM via_chat vc WHERE vc.client_id = c.id))
  ),
  filtered AS (
    SELECT b.* FROM base b
     WHERE p_filter IS NULL OR p_filter = 'all'
        OR (p_filter = 'in_leads'     AND EXISTS (SELECT 1 FROM lead_contacts lc WHERE lc.client_id = b.id))
        OR (p_filter = 'not_in_leads' AND NOT EXISTS (SELECT 1 FROM lead_contacts lc WHERE lc.client_id = b.id))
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
-- 2. Políticas: leads (volver a dos políticas) y auth.uid() sin envolver
-- ============================================================
DROP POLICY IF EXISTS leads_select ON public.leads;
CREATE POLICY leads_select ON public.leads AS PERMISSIVE FOR SELECT TO authenticated
  USING ((deleted_at IS NULL) AND can_access('leads.view'::text, organization_id, branch_id, assigned_user_id));
CREATE POLICY leads_select_trash ON public.leads AS PERMISSIVE FOR SELECT TO authenticated
  USING ((deleted_at IS NOT NULL) AND can_access('leads.delete'::text, organization_id, branch_id, assigned_user_id));

DO $$
DECLARE
  r record;
  v_wrap constant text := '\(\s*select\s+auth\.uid\(\)(\s+as\s+uid)?\s*\)';
  v_sql text;
BEGIN
  FOR r IN
    SELECT p.schemaname, p.tablename, p.policyname, p.qual, p.with_check
      FROM pg_policies p
     WHERE (p.schemaname, p.tablename, p.policyname) IN (VALUES
       ('public','ai_user_limits','ai_user_limits_select'),('public','chat_deleted_files','chat_deleted_files_own'),('public','chat_messages','chat_messages_update'),('public','chat_reactions','chat_reactions_delete'),('public','chat_reactions','chat_reactions_insert'),('public','chat_stickers','chat_stickers_delete'),('public','chat_stickers','chat_stickers_insert'),('public','chat_stickers','chat_stickers_select'),('public','lead_activities','lead_activities_update'),('public','lead_imports','lead_imports_select'),('public','minute_ledger','minute_ledger_select'),('public','notifications','notifications_select'),('public','platform_admins','platform_admins_select_self'),('public','platform_support_sessions','support_sessions_select'),('public','profiles','profiles_select'),('public','profiles','profiles_update'),('public','task_comments','task_comments_update'),('public','tasks','tasks_select'),('public','tasks','tasks_update'),('public','user_branches','user_branches_delete'),('public','user_branches','user_branches_insert'),('public','user_branches','user_branches_update'),('public','user_goals','user_goals_delete'),('public','user_goals','user_goals_insert'),('public','user_goals','user_goals_select'),('public','user_goals','user_goals_update'),('public','user_minutes','user_minutes_select'),('public','user_permissions','user_permissions_select'),('public','user_preferences','user_prefs_select'),('public','wa_channel_users','wa_channel_users_select'),('public','wa_conversation_reads','wa_reads_select'),('storage','objects','chat_files_delete_removed'),('storage','objects','profile_media_delete'),('storage','objects','profile_media_insert'),('storage','objects','profile_media_update'))
  LOOP
    v_sql := format('ALTER POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename)
          || CASE WHEN r.qual IS NOT NULL THEN ' USING (' || regexp_replace(r.qual, v_wrap, 'auth.uid()', 'gi') || ')' ELSE '' END
          || CASE WHEN r.with_check IS NOT NULL THEN ' WITH CHECK (' || regexp_replace(r.with_check, v_wrap, 'auth.uid()', 'gi') || ')' ELSE '' END;
    EXECUTE v_sql;
  END LOOP;
END $$;

-- ============================================================
-- 3. Índices duplicados: recrearlos tal como estaban
-- ============================================================
CREATE INDEX IF NOT EXISTS idx_audit_logs_org_time ON public.audit_logs USING btree (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_user_time ON public.calls USING btree (user_id, initiated_at DESC);
CREATE INDEX IF NOT EXISTS idx_leads_email_norm ON public.leads USING btree (organization_id, email_normalized) WHERE ((deleted_at IS NULL) AND (email_normalized IS NOT NULL));
CREATE INDEX IF NOT EXISTS idx_leads_org_email_norm ON public.leads USING btree (organization_id, email_normalized) WHERE ((deleted_at IS NULL) AND (email_normalized IS NOT NULL));

-- ============================================================
-- 4. Índices nuevos (D y G): eliminarlos
-- ============================================================
DROP INDEX IF EXISTS public.idx_wa_conv_org_last_nl;
DROP INDEX IF EXISTS public.idx_wa_conv_channel_last_nl;

DROP INDEX IF EXISTS public.idx_ai_user_limits_group_id_organization_id;
DROP INDEX IF EXISTS public.idx_automation_rules_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_automation_rules_organization_id;
DROP INDEX IF EXISTS public.idx_automation_runs_rule_id_organization_id;
DROP INDEX IF EXISTS public.idx_call_recordings_call_id_organization_id;
DROP INDEX IF EXISTS public.idx_call_transcripts_call_id_organization_id;
DROP INDEX IF EXISTS public.idx_calls_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_calls_from_number_id_organization_id;
DROP INDEX IF EXISTS public.idx_calls_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_calls_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_members_conversation_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_members_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_messages_conversation_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_messages_forwarded_from;
DROP INDEX IF EXISTS public.idx_chat_messages_reply_to_id;
DROP INDEX IF EXISTS public.idx_chat_messages_sender_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_pinned_messages_message_id;
DROP INDEX IF EXISTS public.idx_chat_pinned_messages_pinned_by;
DROP INDEX IF EXISTS public.idx_chat_reactions_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_stickers_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_chat_ticket_scan_ticket_id;
DROP INDEX IF EXISTS public.idx_client_operator_map_user_id;
DROP INDEX IF EXISTS public.idx_client_policy_secrets_client_id_organization_id;
DROP INDEX IF EXISTS public.idx_client_portals_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_funnel_stages_funnel_id_organization_id;
DROP INDEX IF EXISTS public.idx_lead_activities_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_lead_ai_profiles_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_lead_import_rows_import_id_organization_id;
DROP INDEX IF EXISTS public.idx_lead_imports_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_lead_tags_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_lead_tags_tag_id_organization_id;
DROP INDEX IF EXISTS public.idx_leads_assigned_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_leads_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_leads_organization_id;
DROP INDEX IF EXISTS public.idx_leads_source_id_organization_id;
DROP INDEX IF EXISTS public.idx_leads_status_id_organization_id;
DROP INDEX IF EXISTS public.idx_opportunities_assigned_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_opportunities_funnel_id_organization_id;
DROP INDEX IF EXISTS public.idx_opportunities_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_opportunities_lost_reason_id_organization_id;
DROP INDEX IF EXISTS public.idx_opportunity_stage_history_opportunity_id_organization_id;
DROP INDEX IF EXISTS public.idx_phone_numbers_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_platform_support_sessions_platform_user_id;
DROP INDEX IF EXISTS public.idx_role_permissions_role_id_organization_id;
DROP INDEX IF EXISTS public.idx_sso_tickets_client_id;
DROP INDEX IF EXISTS public.idx_task_comments_task_id_organization_id;
DROP INDEX IF EXISTS public.idx_task_comments_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_task_history_task_id_organization_id;
DROP INDEX IF EXISTS public.idx_task_links_organization_id;
DROP INDEX IF EXISTS public.idx_task_sync_events_organization_id;
DROP INDEX IF EXISTS public.idx_tasks_assigned_to_organization_id;
DROP INDEX IF EXISTS public.idx_tasks_completed_by_organization_id;
DROP INDEX IF EXISTS public.idx_tasks_created_by_organization_id;
DROP INDEX IF EXISTS public.idx_tasks_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_tasks_opportunity_id_organization_id;
DROP INDEX IF EXISTS public.idx_ticket_attachments_uploaded_by;
DROP INDEX IF EXISTS public.idx_ticket_comments_user_id;
DROP INDEX IF EXISTS public.idx_ticket_events_user_id;
DROP INDEX IF EXISTS public.idx_ticket_inbox_organization_id;
DROP INDEX IF EXISTS public.idx_ticket_inbox_ticket_id;
DROP INDEX IF EXISTS public.idx_ticket_occurrences_reported_by;
DROP INDEX IF EXISTS public.idx_ticket_settings_default_assignee;
DROP INDEX IF EXISTS public.idx_ticket_settings_monitor_user;
DROP INDEX IF EXISTS public.idx_tickets_approved_by;
DROP INDEX IF EXISTS public.idx_tickets_assigned_to;
DROP INDEX IF EXISTS public.idx_tickets_closed_by;
DROP INDEX IF EXISTS public.idx_tickets_created_by;
DROP INDEX IF EXISTS public.idx_tickets_merged_into;
DROP INDEX IF EXISTS public.idx_tickets_resolved_by;
DROP INDEX IF EXISTS public.idx_user_branches_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_user_goals_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_user_minutes_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_user_portals_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_user_roles_role_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_channel_users_channel_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_channel_users_user_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_channels_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_conversations_branch_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_conversations_channel_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_conversations_lead_id_organization_id;
DROP INDEX IF EXISTS public.idx_wa_messages_conversation_id_organization_id;
DROP INDEX IF EXISTS public.idx_webhook_deliveries_rule_id_organization_id;

COMMIT;
