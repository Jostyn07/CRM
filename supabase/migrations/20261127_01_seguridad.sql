-- Ruta: supabase/migrations/20261127_01_seguridad.sql
-- Fase 1 · SEGURIDAD (proyecto Supabase kpddxibbgotohyaofeuq)
--
-- Qué hace:
--   1. Helpers de chequeo (_org_ok, _guard_org, _require_user).
--   2. Endurece funciones críticas (seed_*, chat_user_name, lead_is_client,
--      org_timezone, client_create_lead, client_operator_map_set, report_kpis,
--      report_daily, get_grantable_role_ids) partiendo de su definición actual.
--   3. Corrige telnyx_costos_por_organizacion (is_owner -> is_platform_owner).
--   4. Quita EXECUTE a PUBLIC/anon en TODAS las funciones de public y lo deja
--      para authenticated y service_role. Lista blanca de anon: VACÍA
--      (el frontend no llama ningún RPC sin sesión; login/registro/SSO usan
--      Edge Functions con service role).
--   5. Cambia los privilegios por defecto para que funciones futuras no
--      hereden EXECUTE a anon/PUBLIC.
--   6. Bloque COMENTADO para reparar el cron telnyx-enforce-minutes.
--
-- NO se ejecutó nada: revisar y aplicar a mano (SQL Editor o CLI).
-- Es idempotente: se puede volver a correr.
-- Los triggers NO se ven afectados (EXECUTE se comprueba al crear el trigger,
-- no al dispararlo) y las funciones SECURITY DEFINER que se llaman entre sí
-- corren como su dueño. Las políticas RLS evalúan funciones con el rol del
-- usuario (authenticated), que conserva EXECUTE. No hay políticas para anon.
-- Para deshacer: ver sección REVERT al final.

BEGIN;

-- =====================================================================
-- 1. Helpers
-- =====================================================================

-- ¿El llamador puede operar sobre esa organización?
--   · service_role / postgres / cron (sin rol anon|authenticated): sí
--   · anon: no
--   · authenticated: su organización, dueño de plataforma o sesión de soporte
CREATE OR REPLACE FUNCTION public._org_ok(p_org uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE v_role text := coalesce(auth.role(), '');
BEGIN
  IF v_role NOT IN ('anon', 'authenticated') THEN RETURN true; END IF;
  IF v_role = 'anon' THEN RETURN false; END IF;
  RETURN p_org IS NOT NULL
     AND (p_org = public.my_org_id() OR public.is_platform_owner() OR public.has_support_access(p_org));
END;
$$;

-- Lanza error si el llamador directo no puede operar sobre p_org.
-- Dentro de un trigger (pg_trigger_depth() > 0) no se comprueba: ahí la
-- función la invoca la propia base (alta de organización).
CREATE OR REPLACE FUNCTION public._guard_org(p_org uuid)
RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF pg_trigger_depth() = 0 AND NOT public._org_ok(p_org) THEN
    RAISE EXCEPTION 'No autorizado para esta organización' USING ERRCODE = '42501';
  END IF;
END;
$$;

-- Lanza error si quien llama es anon o un authenticated sin usuario.
CREATE OR REPLACE FUNCTION public._require_user()
RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF auth.uid() IS NULL AND coalesce(auth.role(), '') IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'No autenticado' USING ERRCODE = '28000';
  END IF;
END;
$$;

-- =====================================================================
-- 2. Funciones críticas
-- =====================================================================

-- 2.1 seed_*: añade PERFORM public._guard_org(p_org) al inicio del cuerpo
--     (se parte de la definición actual; idempotente).
DO $$
DECLARE r record; d text;
BEGIN
  FOR r IN
    SELECT p.oid
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('seed_account_security','seed_ai','seed_automations','seed_call_permissions',
                         'seed_chat','seed_clients','seed_funnels','seed_lead_config','seed_org_logo',
                         'seed_reports','seed_tasks','seed_tickets','seed_whatsapp')
  LOOP
    d := pg_get_functiondef(r.oid);
    CONTINUE WHEN d LIKE '%_guard_org%';
    d := regexp_replace(d, '\mBEGIN\M', E'BEGIN\n  PERFORM public._guard_org(p_org);', '');
    EXECUTE d;
  END LOOP;
END $$;

-- seed_tickets_scan_chat estaba en SQL puro: se reescribe en plpgsql con el chequeo
CREATE OR REPLACE FUNCTION public.seed_tickets_scan_chat(p_org uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  PERFORM public._guard_org(p_org);
  INSERT INTO public.role_permissions (role_id, organization_id, permission_key, scope)
  SELECT r.id, r.organization_id, 'tickets.scan_chat', 'organization'
    FROM public.roles r
   WHERE r.organization_id = p_org AND r.is_system AND r.key = 'organization_admin'
  ON CONFLICT (role_id, permission_key) DO NOTHING;
END;
$$;

-- 2.2 Funciones que usan la sesión: exigen usuario autenticado al entrar
DO $$
DECLARE r record; d text;
BEGIN
  FOR r IN
    SELECT p.oid
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('client_create_lead','client_operator_map_set','report_kpis','report_daily')
  LOOP
    d := pg_get_functiondef(r.oid);
    CONTINUE WHEN d LIKE '%_require_user%';
    d := regexp_replace(d, '\mBEGIN\M', E'BEGIN\n  PERFORM public._require_user();', '');
    EXECUTE d;
  END LOOP;
END $$;

-- 2.3 chat_user_name: solo devuelve nombre/correo si comparte organización
--     (o es uno mismo / dueño de plataforma / soporte / llamada interna).
--     En otro caso devuelve 'Usuario', nunca el correo.
CREATE OR REPLACE FUNCTION public.chat_user_name(p_user uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT CASE
           WHEN p.id = auth.uid() OR public._org_ok(p.organization_id)
             THEN COALESCE(nullif(p.full_name, ''), p.email, 'Usuario')
           ELSE 'Usuario'
         END
    FROM public.profiles p
   WHERE p.id = p_user;
$$;

-- 2.4 lead_is_client: solo responde para la organización del llamador
CREATE OR REPLACE FUNCTION public.lead_is_client(p_org uuid, p_phone text, p_email text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT public._org_ok(p_org)
     AND EXISTS (SELECT 1 FROM public.client_contacts cc
                  WHERE cc.organization_id = p_org AND cc.value IN (p_phone, p_email));
$$;

-- 2.5 org_timezone: otra organización -> zona por defecto (no filtra su configuración)
CREATE OR REPLACE FUNCTION public.org_timezone(p_org uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT COALESCE(
    (SELECT nullif(settings->>'timezone', '') FROM public.organization_settings
      WHERE organization_id = p_org
        AND public._org_ok(p_org)
        AND (settings->>'timezone') IN (SELECT name FROM pg_catalog.pg_timezone_names)),
    'America/Bogota');
$$;

-- 2.6 get_grantable_role_ids: sin usuario no devuelve nada
CREATE OR REPLACE FUNCTION public.get_grantable_role_ids()
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT id FROM public.roles
   WHERE auth.uid() IS NOT NULL
     AND organization_id = public.my_org_id() AND public.can_grant_role(id);
$$;

-- 2.7 telnyx_costos_por_organizacion: is_owner() no existe -> is_platform_owner()
--     AVISO: el cuerpo también usa public.segundos_facturables() y la tabla
--     telnyx_cdr, que NO existen hoy en la base (y calls.duracion_segundos, que
--     tampoco: es duration_seconds). Tras este cambio el chequeo de dueño
--     funciona, pero la función seguirá fallando al ejecutarse hasta que se
--     creen/ajusten esos objetos (fuera del alcance de esta fase).
DO $$
DECLARE d text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO d
    FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'telnyx_costos_por_organizacion';
  IF d IS NOT NULL AND d LIKE '%is_owner()%' THEN
    EXECUTE replace(d, 'is_owner()', 'public.is_platform_owner()');
  END IF;
END $$;

-- =====================================================================
-- 3. Permisos de EXECUTE
-- =====================================================================

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon;
GRANT  EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated, service_role;

-- Lista blanca de anon: VACÍA.
-- Motivo: no hay ningún supabase.rpc(...) sin sesión en el frontend. Login,
-- registro (register-organization), SSO (sso), recuperación y aceptar
-- invitación usan supabase.auth.* o Edge Functions con service role.
-- Si algún día hace falta, añadir aquí, p. ej.:
--   GRANT EXECUTE ON FUNCTION public.nombre(args) TO anon;

-- Funciones solo internas: ni siquiera authenticated debe llamarlas por RPC
-- (las ejecutan triggers / funciones SECURITY DEFINER / service_role).
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND (p.proname LIKE 'seed\_%' OR p.proname IN ('_org_ok', '_guard_org', '_require_user'))
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM authenticated', r.sig);
  END LOOP;
END $$;

-- Funciones futuras: no heredan EXECUTE a PUBLIC ni a anon
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
-- (authenticated y service_role siguen recibiéndolo por los defaults actuales de public)

COMMIT;

-- =====================================================================
-- 4. Cron telnyx-enforce-minutes (jobid 2) -- NO EJECUTAR TAL CUAL
-- =====================================================================
-- Hoy el comando del job tiene literales '<PROJECT_REF>' y '<CRON_SECRET>':
-- la llamada a la Edge Function nunca funciona (404) y las llamadas de quien
-- agotó sus minutos no se cuelgan. La función ya exige el header x-cron-secret
-- (secret CRON_SECRET de la Edge Function).
-- El USUARIO debe sustituir:
--   <PROJECT_REF>  -> kpddxibbgotohyaofeuq  (ref del proyecto)
--   <CRON_SECRET>  -> el MISMO valor que el secret CRON_SECRET de la función
--                     (Dashboard > Edge Functions > Secrets). No lo pegues en
--                     un repositorio: lo ideal es guardarlo en Vault
--                     (select vault.create_secret('...', 'cron_secret');) y
--                     leerlo con (select decrypted_secret from vault.decrypted_secrets
--                     where name = 'cron_secret').
--
-- select cron.alter_job(
--   job_id  := 2,
--   command := $cmd$
--     SELECT net.http_post(
--       url     := 'https://<PROJECT_REF>.supabase.co/functions/v1/telnyx-enforce-minutes',
--       headers := jsonb_build_object(
--                    'Content-Type', 'application/json',
--                    'x-cron-secret', '<CRON_SECRET>'),
--       body    := '{}'::jsonb
--     );
--   $cmd$
-- );

-- =====================================================================
-- REVERT (volver al estado anterior; ejecutar a mano si algo se rompe)
-- =====================================================================
-- 1) Devolver EXECUTE como estaba (PUBLIC + anon + authenticated + service_role):
--    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO PUBLIC, anon, authenticated, service_role;
-- 2) Privilegios por defecto como estaban:
--    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon;
--    ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
-- 3) Chequeos de las funciones críticas: quitar las líneas
--      PERFORM public._guard_org(p_org);   (seed_*)
--      PERFORM public._require_user();     (client_create_lead, client_operator_map_set, report_kpis, report_daily)
--    volviendo a crear cada función con CREATE OR REPLACE desde la definición
--    original (guardada en el historial de la base / respaldo previo). Para
--    chat_user_name, lead_is_client, org_timezone y get_grantable_role_ids las
--    definiciones originales eran:
--      chat_user_name:  SELECT COALESCE(nullif(full_name,''), email, 'Usuario') FROM public.profiles WHERE id = p_user;
--      lead_is_client:  SELECT EXISTS (SELECT 1 FROM public.client_contacts cc WHERE cc.organization_id = p_org AND cc.value IN (p_phone, p_email));
--      org_timezone:    sin "AND public._org_ok(p_org)" en el SELECT interno
--      get_grantable_role_ids: sin "auth.uid() IS NOT NULL AND"
--    (todas LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '').
--    seed_tickets_scan_chat era LANGUAGE sql con solo el INSERT.
-- 4) telnyx_costos_por_organizacion: cambiar public.is_platform_owner() por is_owner()
--    (no recomendado: is_owner() no existe).
-- 5) Helpers (opcional, tras el paso 3):
--    DROP FUNCTION public._guard_org(uuid), public._org_ok(uuid), public._require_user();
-- 6) Cron: nada que revertir (el bloque está comentado).
