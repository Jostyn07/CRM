-- Ruta: supabase/migrations/20261127_03_optimizacion_indices_concurrently.sql
-- Version CONCURRENTLY de los indices de 20261127_03_optimizacion.sql (secciones D y G).
-- NO envolver en BEGIN/COMMIT. Ejecutar UNA sentencia por vez fuera de transaccion:
--   psql "$DATABASE_URL" -f este_archivo.sql   (psql ejecuta cada sentencia en autocommit)
-- El SQL editor de Supabase envuelve el texto en una transaccion: pegar y ejecutar UNA linea por vez.
-- Si una falla deja un indice INVALID: DROP INDEX CONCURRENTLY <nombre>; y reintentar.
-- Si se aplica este archivo, quitar las lineas CREATE INDEX de la migracion principal (o dejarlas: son IF NOT EXISTS).

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_conv_org_last_nl ON public.wa_conversations (organization_id, last_message_at DESC NULLS LAST);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_conv_channel_last_nl ON public.wa_conversations (channel_id, last_message_at DESC NULLS LAST);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ai_user_limits_group_id_organization_id ON public.ai_user_limits (group_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_rules_branch_id_organization_id ON public.automation_rules (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_rules_organization_id ON public.automation_rules (organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_automation_runs_rule_id_organization_id ON public.automation_runs (rule_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_call_recordings_call_id_organization_id ON public.call_recordings (call_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_call_transcripts_call_id_organization_id ON public.call_transcripts (call_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_calls_branch_id_organization_id ON public.calls (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_calls_from_number_id_organization_id ON public.calls (from_number_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_calls_lead_id_organization_id ON public.calls (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_calls_user_id_organization_id ON public.calls (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_members_conversation_id_organization_id ON public.chat_members (conversation_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_members_user_id_organization_id ON public.chat_members (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_conversation_id_organization_id ON public.chat_messages (conversation_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_forwarded_from ON public.chat_messages (forwarded_from);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_reply_to_id ON public.chat_messages (reply_to_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_messages_sender_id_organization_id ON public.chat_messages (sender_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_pinned_messages_message_id ON public.chat_pinned_messages (message_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_pinned_messages_pinned_by ON public.chat_pinned_messages (pinned_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_reactions_user_id_organization_id ON public.chat_reactions (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_stickers_user_id_organization_id ON public.chat_stickers (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chat_ticket_scan_ticket_id ON public.chat_ticket_scan (ticket_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_client_operator_map_user_id ON public.client_operator_map (user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_client_policy_secrets_client_id_organization_id ON public.client_policy_secrets (client_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_client_portals_branch_id_organization_id ON public.client_portals (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_funnel_stages_funnel_id_organization_id ON public.funnel_stages (funnel_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lead_activities_lead_id_organization_id ON public.lead_activities (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lead_ai_profiles_lead_id_organization_id ON public.lead_ai_profiles (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lead_import_rows_import_id_organization_id ON public.lead_import_rows (import_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lead_imports_branch_id_organization_id ON public.lead_imports (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lead_tags_lead_id_organization_id ON public.lead_tags (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_lead_tags_tag_id_organization_id ON public.lead_tags (tag_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_assigned_user_id_organization_id ON public.leads (assigned_user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_branch_id_organization_id ON public.leads (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_organization_id ON public.leads (organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_source_id_organization_id ON public.leads (source_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_status_id_organization_id ON public.leads (status_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_opportunities_assigned_user_id_organization_id ON public.opportunities (assigned_user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_opportunities_funnel_id_organization_id ON public.opportunities (funnel_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_opportunities_lead_id_organization_id ON public.opportunities (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_opportunities_lost_reason_id_organization_id ON public.opportunities (lost_reason_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_opportunity_stage_history_opportunity_id_organization_id ON public.opportunity_stage_history (opportunity_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_phone_numbers_branch_id_organization_id ON public.phone_numbers (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_platform_support_sessions_platform_user_id ON public.platform_support_sessions (platform_user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_role_permissions_role_id_organization_id ON public.role_permissions (role_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sso_tickets_client_id ON public.sso_tickets (client_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_comments_task_id_organization_id ON public.task_comments (task_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_comments_user_id_organization_id ON public.task_comments (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_history_task_id_organization_id ON public.task_history (task_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_links_organization_id ON public.task_links (organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_sync_events_organization_id ON public.task_sync_events (organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_assigned_to_organization_id ON public.tasks (assigned_to, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_completed_by_organization_id ON public.tasks (completed_by, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_created_by_organization_id ON public.tasks (created_by, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_lead_id_organization_id ON public.tasks (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tasks_opportunity_id_organization_id ON public.tasks (opportunity_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_attachments_uploaded_by ON public.ticket_attachments (uploaded_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_comments_user_id ON public.ticket_comments (user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_events_user_id ON public.ticket_events (user_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_inbox_organization_id ON public.ticket_inbox (organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_inbox_ticket_id ON public.ticket_inbox (ticket_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_occurrences_reported_by ON public.ticket_occurrences (reported_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_settings_default_assignee ON public.ticket_settings (default_assignee);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ticket_settings_monitor_user ON public.ticket_settings (monitor_user);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_approved_by ON public.tickets (approved_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_assigned_to ON public.tickets (assigned_to);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_closed_by ON public.tickets (closed_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_created_by ON public.tickets (created_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_merged_into ON public.tickets (merged_into);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_tickets_resolved_by ON public.tickets (resolved_by);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_branches_branch_id_organization_id ON public.user_branches (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_goals_user_id_organization_id ON public.user_goals (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_minutes_user_id_organization_id ON public.user_minutes (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_portals_user_id_organization_id ON public.user_portals (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_roles_role_id_organization_id ON public.user_roles (role_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_channel_users_channel_id_organization_id ON public.wa_channel_users (channel_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_channel_users_user_id_organization_id ON public.wa_channel_users (user_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_channels_branch_id_organization_id ON public.wa_channels (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_conversations_branch_id_organization_id ON public.wa_conversations (branch_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_conversations_channel_id_organization_id ON public.wa_conversations (channel_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_conversations_lead_id_organization_id ON public.wa_conversations (lead_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wa_messages_conversation_id_organization_id ON public.wa_messages (conversation_id, organization_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_webhook_deliveries_rule_id_organization_id ON public.webhook_deliveries (rule_id, organization_id);
