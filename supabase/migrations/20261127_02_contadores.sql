-- Ruta: supabase/migrations/20261127_02_contadores.sql
-- Fase 2: contadores de no leídos mantenidos por trigger + tiempo real filtrado.
--
-- Qué hace
--  CHAT
--   * chat_members.unread_count: contador por (conversación, usuario). Lo sube un
--     trigger AFTER INSERT en chat_messages (a todos los miembros menos el autor,
--     sin mensajes de sistema) y lo baja a 0 cualquier cambio de last_read_at
--     (chat_mark_read, chat_clear y el envío del propio autor).
--   * chat_unread_total() = SUM(unread_count) de mis chats no silenciados.
--   * chat_mark_read ya NO inserta una fila por mensaje en chat_message_reads: solo
--     mueve el puntero last_read_at (y solo si hay algo pendiente). Los "visto" (✓✓)
--     del front se calculan desde last_read_at de cada miembro.
--   * chat_my_conversations: "unread" sale del contador (antes, subconsulta por chat).
--   * chat_members entra a la publicación realtime (el front se suscribe con
--     filter user_id=eq.<uid>); chat_message_reads sale (ya no recibe filas).
--  WHATSAPP
--   * Los chats de WhatsApp no tienen "miembros": quién los ve depende de permisos
--     por organización/sucursal/asignación (can_access usa el usuario de la sesión),
--     así que no se puede repartir un contador por usuario desde un trigger.
--     Se usa un modelo de puntero: wa_conversation_counters.inbound_seq (nº de
--     mensajes entrantes de la conversación, subido por trigger) y
--     wa_conversation_reads.read_seq (valor de inbound_seq cuando ese usuario la
--     leyó, fijado por wa_mark_read). No leídos = min(inbound_seq - read_seq, 100).
--   * wa_unread_total() usa solo conversaciones con no leídos y resuelve la
--     visibilidad por alcance (organización / sucursal / propios) sin llamar a
--     can_access fila por fila (era lo que costaba ~2,5 s).
--  SESIÓN
--   * my_heartbeat(): registra el equipo (opcional) y dice si la sesión sigue viva
--     en UNA sola llamada (antes: log_my_access + my_session_alive).
--
-- Aplicar ANTES de publicar el front nuevo. Cómo revertir: bloque "-- REVERT" al final.
-- Nota de bloqueo: se bloquean un instante INSERT en chat_messages y wa_messages
-- para que el cálculo inicial y el trigger no se pisen. Ejecutar en horario de poco uso.

begin;

lock table public.chat_messages in share row exclusive mode;
lock table public.wa_messages   in share row exclusive mode;

-- =====================================================================
-- CHAT
-- =====================================================================
alter table public.chat_members add column if not exists unread_count integer not null default 0;

-- Cálculo inicial (misma regla que el total anterior; además ignora lo anterior
-- a joined_at, que antes inflaba el contador de quien entraba a un grupo)
update public.chat_members me
   set unread_count = c.n
  from (
    select mb.conversation_id, mb.user_id, count(m.id)::integer as n
      from public.chat_members mb
      join public.chat_messages m
        on m.conversation_id = mb.conversation_id
       and m.sender_id <> mb.user_id
       and m.kind <> 'system'
       and m.created_at >= mb.joined_at
       and (mb.last_read_at is null or m.created_at > mb.last_read_at)
     group by mb.conversation_id, mb.user_id
  ) c
 where me.conversation_id = c.conversation_id and me.user_id = c.user_id;

-- Cualquier avance de last_read_at deja el contador en 0
create or replace function public.chat_members_reset_unread()
returns trigger language plpgsql set search_path to '' as $$
begin
  NEW.unread_count := 0;
  return NEW;
end;
$$;

drop trigger if exists chat_members_reset_unread on public.chat_members;
create trigger chat_members_reset_unread
  before update on public.chat_members
  for each row
  when (NEW.last_read_at is distinct from OLD.last_read_at)
  execute function public.chat_members_reset_unread();

-- Mensaje nuevo: +1 a los demás miembros (el autor se resetea porque
-- chat_messages_after mueve su last_read_at)
create or replace function public.chat_unread_bump()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  update public.chat_members
     set unread_count = unread_count + 1
   where conversation_id = NEW.conversation_id
     and user_id <> NEW.sender_id;
  return null;
end;
$$;

drop trigger if exists chat_messages_unread_bump on public.chat_messages;
create trigger chat_messages_unread_bump
  after insert on public.chat_messages
  for each row
  when (NEW.kind <> 'system')
  execute function public.chat_unread_bump();

create or replace function public.chat_unread_total()
returns bigint language sql stable security definer set search_path to '' as $$
  select coalesce(sum(me.unread_count), 0)::bigint
    from public.chat_members me
   where me.user_id = auth.uid() and public.is_active_user()
     and me.unread_count > 0
     and (me.muted_until is null or me.muted_until <= now());
$$;

create or replace function public.chat_mark_read(p_conversation uuid)
returns void language plpgsql security definer set search_path to '' as $$
begin
  if not public.is_chat_member(p_conversation) then
    return;
  end if;
  -- Solo escribe si hay algo pendiente (o si hay que quitar "leer más tarde"):
  -- abrir un chat al día no genera escrituras ni eventos de tiempo real.
  update public.chat_members
     set last_read_at = now(), unread_count = 0
   where conversation_id = p_conversation and user_id = auth.uid()
     and (unread_count > 0 or last_read_at is null or read_later);
end;
$$;

-- chat_my_conversations: igual que antes, salvo "unread" (ahora el contador)
create or replace function public.chat_my_conversations()
 returns table(conversation_id uuid, kind text, title text, other_user_id uuid, member_count bigint, my_role text, last_message_at timestamp with time zone, last_message_preview text, last_sender_id uuid, unread bigint, system_key text, read_later boolean, cleared_at timestamp with time zone, needs_reply boolean, pinned_at timestamp with time zone, photo_url text, muted_until timestamp with time zone, group_archived_at timestamp with time zone, archived boolean)
 language sql stable security definer set search_path to ''
as $function$
  SELECT c.id, c.kind, c.title,
         CASE WHEN c.kind = 'direct' THEN
           (SELECT o.user_id FROM public.chat_members o WHERE o.conversation_id = c.id AND o.user_id <> auth.uid() LIMIT 1) END,
         (SELECT count(*) FROM public.chat_members o WHERE o.conversation_id = c.id),
         me.role,
         COALESCE(c.last_message_at, c.created_at),
         CASE WHEN me.cleared_at IS NOT NULL AND c.last_message_at <= me.cleared_at THEN NULL ELSE c.last_message_preview END,
         CASE WHEN me.cleared_at IS NOT NULL AND c.last_message_at <= me.cleared_at THEN NULL ELSE c.last_sender_id END,
         me.unread_count::bigint,
         c.system_key, me.read_later, me.cleared_at,
         (c.kind = 'direct' AND c.last_sender_id IS NOT NULL AND c.last_sender_id <> auth.uid()
          AND (me.cleared_at IS NULL OR c.last_message_at > me.cleared_at)
          AND (me.no_reply_at IS NULL OR me.no_reply_at < c.last_message_at)),
         me.pinned_at,
         c.photo_url,
         CASE WHEN me.muted_until > now() THEN me.muted_until END,
         c.archived_at,
         (c.archived_at IS NOT NULL
          OR (me.archived_at IS NOT NULL AND (c.last_message_at IS NULL OR c.last_message_at <= me.archived_at)))
  FROM public.chat_members me
  JOIN public.chat_conversations c ON c.id = me.conversation_id
  WHERE me.user_id = auth.uid() AND public.is_active_user()
    AND (c.kind IN ('group', 'notes') OR me.pinned_at IS NOT NULL
         OR (c.last_message_at IS NOT NULL AND (me.cleared_at IS NULL OR c.last_message_at > me.cleared_at)))
  ORDER BY (me.pinned_at IS NOT NULL) DESC, me.pinned_at ASC, (c.kind = 'notes') DESC, me.read_later DESC, COALESCE(c.last_message_at, c.created_at) DESC;
$function$;

-- Tiempo real: chat_members sí (filtrado por user_id en el front); reads ya no
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_members') then
    alter publication supabase_realtime add table public.chat_members;
  end if;
  if exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'chat_message_reads') then
    alter publication supabase_realtime drop table public.chat_message_reads;
  end if;
end $$;

-- =====================================================================
-- WHATSAPP (modelo de puntero)
-- =====================================================================
create table if not exists public.wa_conversation_counters (
  conversation_id uuid primary key references public.wa_conversations(id) on delete cascade,
  inbound_seq     bigint not null default 0
);
alter table public.wa_conversation_counters enable row level security;  -- sin políticas: solo funciones SECURITY DEFINER

alter table public.wa_conversation_reads add column if not exists read_seq bigint;

insert into public.wa_conversation_counters (conversation_id, inbound_seq)
select m.conversation_id, count(*) from public.wa_messages m where m.direction = 'in' group by m.conversation_id
on conflict (conversation_id) do update set inbound_seq = excluded.inbound_seq;

update public.wa_conversation_reads r
   set read_seq = (select count(*) from public.wa_messages m
                    where m.conversation_id = r.conversation_id and m.direction = 'in'
                      and m.created_at <= r.last_read_at)
 where r.last_read_at is not null;

create or replace function public.wa_inbound_bump()
returns trigger language plpgsql security definer set search_path to '' as $$
begin
  insert into public.wa_conversation_counters as c (conversation_id, inbound_seq)
  values (NEW.conversation_id, 1)
  on conflict (conversation_id) do update set inbound_seq = c.inbound_seq + 1;
  return null;
end;
$$;

drop trigger if exists wa_messages_inbound_bump on public.wa_messages;
create trigger wa_messages_inbound_bump
  after insert on public.wa_messages
  for each row
  when (NEW.direction = 'in')
  execute function public.wa_inbound_bump();

create or replace function public.wa_mark_read(p_conversation uuid)
returns void language plpgsql security definer set search_path to '' as $$
begin
  if not public.wa_can_view_conversation(p_conversation) then return; end if;
  insert into public.wa_conversation_reads (conversation_id, user_id, last_read_at, read_later, read_seq)
  values (p_conversation, auth.uid(), now(), false,
          coalesce((select inbound_seq from public.wa_conversation_counters where conversation_id = p_conversation), 0))
  on conflict (conversation_id, user_id) do update
     set last_read_at = now(), read_later = false, read_seq = excluded.read_seq;
end;
$$;

create or replace function public.wa_unread_total()
returns bigint language plpgsql stable security definer set search_path to '' as $$
declare
  v_scope text := public.permission_scope('whatsapp.view');
  v_total bigint;
begin
  with ch as (
    select c.id from public.wa_channels c
     where c.organization_id = public.my_org_id() and public.wa_can_use_channel(c.id)
  ), cand as (
    select cv.id, cv.lead_id, cv.branch_id,
           least(k.inbound_seq - coalesce(r.read_seq, 0), 100) as n
      from public.wa_conversation_counters k
      join public.wa_conversations cv on cv.id = k.conversation_id
      join ch on ch.id = cv.channel_id
      left join public.wa_conversation_reads r on r.conversation_id = cv.id and r.user_id = auth.uid()
     where k.inbound_seq > coalesce(r.read_seq, 0)
  )
  select coalesce(sum(cand.n), 0) into v_total
    from cand
   where case v_scope
           when 'organization' then true
           when 'branch' then cand.branch_id = any (public.my_branch_ids())
           when 'own' then exists (select 1 from public.leads l where l.id = cand.lead_id and l.assigned_user_id = auth.uid())
           else cand.id in (select v.id from public.wa_visible_conversations(null) v)
         end;
  return v_total;
end;
$$;

-- =====================================================================
-- SESIÓN: un solo latido
-- =====================================================================
create or replace function public.my_heartbeat(p_client_id text, p_device text, p_browser text, p_os text, p_user_agent text, p_log boolean default true)
returns boolean language plpgsql security definer set search_path to '' as $$
begin
  if p_log then
    perform public.log_my_access(p_client_id, p_device, p_browser, p_os, p_user_agent, false);
  end if;
  return public.my_session_alive();
end;
$$;
revoke all on function public.my_heartbeat(text, text, text, text, text, boolean) from public, anon;
grant execute on function public.my_heartbeat(text, text, text, text, text, boolean) to authenticated;

commit;

-- =====================================================================
-- REVERT (ejecutar en este orden; restaura las definiciones anteriores)
-- =====================================================================
-- begin;
-- drop function if exists public.my_heartbeat(text, text, text, text, text, boolean);
-- drop trigger if exists wa_messages_inbound_bump on public.wa_messages;
-- drop function if exists public.wa_inbound_bump();
-- create or replace function public.wa_mark_read(p_conversation uuid) returns void language plpgsql security definer set search_path to '' as $$
-- begin
--   if not public.wa_can_view_conversation(p_conversation) then return; end if;
--   insert into public.wa_conversation_reads (conversation_id, user_id, last_read_at, read_later)
--   values (p_conversation, auth.uid(), now(), false)
--   on conflict (conversation_id, user_id) do update set last_read_at = now(), read_later = false;
-- end; $$;
-- create or replace function public.wa_unread_total() returns bigint language sql stable security definer set search_path to '' as $$
--   select coalesce(sum((select count(*) from (select 1 from public.wa_messages m
--            where m.conversation_id = cv.id and m.direction = 'in'
--              and m.created_at > coalesce(r.last_read_at, '-infinity') limit 100) x)), 0)::bigint
--   from public.wa_conversations cv
--   left join public.wa_conversation_reads r on r.conversation_id = cv.id and r.user_id = auth.uid()
--   where cv.id in (select v.id from public.wa_visible_conversations(null) v)
--     and cv.last_message_at > coalesce(r.last_read_at, '-infinity');
-- $$;
-- alter table public.wa_conversation_reads drop column if exists read_seq;
-- drop table if exists public.wa_conversation_counters;
--
-- do $$ begin
--   if exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='chat_members') then
--     alter publication supabase_realtime drop table public.chat_members; end if;
--   if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='chat_message_reads') then
--     alter publication supabase_realtime add table public.chat_message_reads; end if;
-- end $$;
--
-- -- chat_my_conversations: volver a la definición anterior; en la columna "unread" usar de nuevo
-- --   (select count(*) from public.chat_messages m where m.conversation_id = c.id and m.sender_id <> auth.uid()
-- --      and m.kind <> 'system' and (me.last_read_at is null or m.created_at > me.last_read_at))
-- create or replace function public.chat_mark_read(p_conversation uuid) returns void language plpgsql security definer set search_path to '' as $$
-- declare v_me uuid := auth.uid(); v_now timestamptz := now();
-- begin
--   if not public.is_chat_member(p_conversation) then return; end if;
--   insert into public.chat_message_reads (message_id, user_id, conversation_id, organization_id, read_at)
--   select m.id, v_me, m.conversation_id, m.organization_id, v_now
--     from public.chat_messages m
--     join public.chat_members me on me.conversation_id = m.conversation_id and me.user_id = v_me
--    where m.conversation_id = p_conversation and m.sender_id <> v_me and m.kind <> 'system'
--      and m.created_at <= v_now and m.created_at >= me.joined_at
--      and (me.last_read_at is null or m.created_at > me.last_read_at - interval '1 minute')
--   on conflict (message_id, user_id) do nothing;
--   update public.chat_members set last_read_at = v_now where conversation_id = p_conversation and user_id = v_me;
-- end; $$;
-- create or replace function public.chat_unread_total() returns bigint language sql stable security definer set search_path to '' as $$
--   select count(*) from public.chat_members me join public.chat_messages m on m.conversation_id = me.conversation_id
--    where me.user_id = auth.uid() and public.is_active_user()
--      and (me.muted_until is null or me.muted_until <= now())
--      and m.sender_id <> auth.uid() and m.kind <> 'system'
--      and (me.last_read_at is null or m.created_at > me.last_read_at);
-- $$;
-- drop trigger if exists chat_messages_unread_bump on public.chat_messages;
-- drop function if exists public.chat_unread_bump();
-- drop trigger if exists chat_members_reset_unread on public.chat_members;
-- drop function if exists public.chat_members_reset_unread();
-- alter table public.chat_members drop column if exists unread_count;
-- commit;
-- (Los "visto" de mensajes leídos después de aplicar esta migración no quedan en chat_message_reads.)
