-- 20261201_05_r2_migracion_chat.sql
-- Permite al script scripts/migrate-storage-to-r2.mjs cambiar
-- chat_messages.attachment_path de '<ruta>' a 'r2:<ruta>'.
-- El trigger chat_messages_before solo deja editar al autor; se añade una
-- excepción ÚNICA: con app.chat_r2_migrate='on' y si el único cambio es
-- añadir el prefijo 'r2:' a la misma ruta. La bandera solo la pone la
-- función chat_r2_relink, ejecutable solo por service_role.
-- REVERT al final.

BEGIN;

CREATE OR REPLACE FUNCTION public.chat_messages_before()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_prefix text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Los mensajes no se pueden borrar' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT organization_id INTO NEW.organization_id FROM public.chat_conversations WHERE id = NEW.conversation_id;
    IF auth.uid() IS NOT NULL THEN
      NEW.sender_id := auth.uid();
      -- Los mensajes de sistema solo los crean las funciones del chat
      IF NEW.kind = 'system' AND pg_trigger_depth() = 1
         AND COALESCE(current_setting('app.chat_system', true), 'off') <> 'on' THEN
        RAISE EXCEPTION 'Tipo de mensaje no permitido' USING ERRCODE = '42501';
      END IF;
    END IF;
    NEW.created_at := now();
    NEW.edited_at  := NULL;
    NEW.deleted_at := NULL;
    NEW.body       := nullif(trim(COALESCE(NEW.body, '')), '');

    -- Adjuntos: deben estar en la carpeta de esta conversación
    -- (stickers: en la carpeta de stickers de la organización)
    IF NEW.attachment_path IS NOT NULL THEN
      v_prefix := CASE WHEN NEW.kind = 'sticker'
                       THEN NEW.organization_id::text || '/stickers/'
                       ELSE NEW.organization_id::text || '/' || NEW.conversation_id::text || '/' END;
      IF left(regexp_replace(NEW.attachment_path, '^r2:', ''), length(v_prefix)) <> v_prefix OR NEW.attachment_path LIKE '%..%' THEN
        RAISE EXCEPTION 'Adjunto inválido' USING ERRCODE = '22023';
      END IF;
    END IF;

    -- Respuesta: al mismo chat
    IF NEW.reply_to_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.chat_messages WHERE id = NEW.reply_to_id AND conversation_id = NEW.conversation_id) THEN
      RAISE EXCEPTION 'Solo puedes responder mensajes de esta conversación' USING ERRCODE = '22023';
    END IF;
    RETURN NEW;
  END IF;

  -- NUEVO: migración a R2 (solo desde chat_r2_relink). Únicamente añade 'r2:'
  -- a la misma ruta; el resto de la fila queda intacto.
  IF COALESCE(current_setting('app.chat_r2_migrate', true), 'off') = 'on' THEN
    IF OLD.attachment_path IS NULL OR NEW.attachment_path IS DISTINCT FROM 'r2:' || OLD.attachment_path THEN
      RAISE EXCEPTION 'Migración R2: cambio no permitido' USING ERRCODE = '42501';
    END IF;
    NEW := OLD;
    NEW.attachment_path := 'r2:' || OLD.attachment_path;
    RETURN NEW;
  END IF;

  -- UPDATE de borrado (solo desde chat_delete_message): vacía el contenido
  IF COALESCE(current_setting('app.chat_delete', true), 'off') = 'on' THEN
    NEW.id := OLD.id; NEW.organization_id := OLD.organization_id; NEW.conversation_id := OLD.conversation_id;
    NEW.sender_id := OLD.sender_id; NEW.created_at := OLD.created_at; NEW.kind := OLD.kind;
    NEW.reply_to_id := OLD.reply_to_id; NEW.edited_at := OLD.edited_at;
    NEW.body := NULL; NEW.attachment_path := NULL; NEW.attachment_name := NULL;
    NEW.attachment_mime := NULL; NEW.attachment_size := NULL; NEW.duration_ms := NULL;
    NEW.deleted_at := COALESCE(OLD.deleted_at, now());
    RETURN NEW;
  END IF;

  -- Un mensaje eliminado ya no se edita
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'El mensaje fue eliminado' USING ERRCODE = '42501';
  END IF;

  -- UPDATE: solo el autor, solo el texto, durante 15 minutos
  IF auth.uid() IS NULL OR OLD.sender_id <> auth.uid() OR OLD.kind IN ('system', 'sticker') THEN
    RAISE EXCEPTION 'Solo el autor puede editar su mensaje' USING ERRCODE = '42501';
  END IF;
  IF now() - OLD.created_at > interval '15 minutes' THEN
    RAISE EXCEPTION 'El mensaje solo se puede editar durante 15 minutos' USING ERRCODE = '42501';
  END IF;
  NEW.id := OLD.id; NEW.organization_id := OLD.organization_id; NEW.conversation_id := OLD.conversation_id;
  NEW.sender_id := OLD.sender_id; NEW.created_at := OLD.created_at; NEW.kind := OLD.kind;
  NEW.attachment_path := OLD.attachment_path; NEW.attachment_name := OLD.attachment_name;
  NEW.attachment_mime := OLD.attachment_mime; NEW.attachment_size := OLD.attachment_size;
  NEW.duration_ms := OLD.duration_ms; NEW.reply_to_id := OLD.reply_to_id; NEW.deleted_at := OLD.deleted_at;
  NEW.body := nullif(trim(COALESCE(NEW.body, '')), '');
  IF OLD.kind = 'text' AND NEW.body IS NULL THEN
    RAISE EXCEPTION 'El mensaje no puede quedar vacío' USING ERRCODE = '22023';
  END IF;
  IF NEW.body IS DISTINCT FROM OLD.body THEN
    INSERT INTO public.chat_message_edits (organization_id, message_id, previous_body, edited_by)
    VALUES (OLD.organization_id, OLD.id, COALESCE(OLD.body, ''), auth.uid());
    NEW.edited_at := now();
  ELSE
    NEW.edited_at := OLD.edited_at;
  END IF;
  RETURN NEW;
END;
$function$;

-- Cambia todas las filas con esa ruta a 'r2:<ruta>'. Devuelve cuántas cambió.
CREATE OR REPLACE FUNCTION public.chat_r2_relink(p_path text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE n integer;
BEGIN
  IF p_path IS NULL OR p_path LIKE 'r2:%' OR p_path LIKE '%..%' THEN
    RAISE EXCEPTION 'Ruta inválida' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.chat_r2_migrate', 'on', true);
  UPDATE public.chat_messages SET attachment_path = 'r2:' || p_path WHERE attachment_path = p_path;
  GET DIAGNOSTICS n = ROW_COUNT;
  PERFORM set_config('app.chat_r2_migrate', 'off', true);
  RETURN n;
END;
$function$;

REVOKE ALL ON FUNCTION public.chat_r2_relink(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.chat_r2_relink(text) TO service_role;

COMMIT;

-- REVERT
-- DROP FUNCTION public.chat_r2_relink(text);
-- y volver a crear chat_messages_before sin el bloque "NUEVO: migración a R2".
