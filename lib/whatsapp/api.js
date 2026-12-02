// Ruta: lib/whatsapp/api.js
// WhatsApp (Fase 4, proveedor temporal Wazzup). La API key nunca pasa por
// el navegador: conectar y enviar se hace por Edge Functions.

import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../supabase/client';
import { isSoundOn, playReceived } from '../sounds';

const BUCKET = 'whatsapp-media';
// Archivos nuevos en Cloudflare R2 (misma variable que el chat interno; activo salvo que valga "0")
const WA_R2 = process.env.NEXT_PUBLIC_CHAT_FILES_R2 !== '0';
const isR2 = (p) => typeof p === 'string' && p.startsWith('r2:');

async function filesFn(body) {
  const { data, error } = await supabase.functions.invoke('chat-files', { body: { ...body, scope: 'wa' } });
  if (error) throw new Error(await fnError(error, 'No se pudo preparar el archivo'));
  return data;
}

async function uploadR2(conversationId, file) {
  const { path, url } = await filesFn({
    action: 'upload',
    conversation_id: conversationId,
    name: file.name,
    mime: file.type || 'application/octet-stream',
    size: file.size,
  });
  const res = await fetch(url, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
  if (!res.ok) throw new Error(`Cloudflare respondió ${res.status}`);
  return path;
}
export const WA_MAX_BYTES = 10 * 1024 * 1024; // límite de Wazzup para WhatsApp

async function fnError(error, fallback) {
  try {
    const body = await error?.context?.json?.();
    if (body?.error) return body.error;
  } catch {
    /* sin cuerpo */
  }
  return error?.message || fallback;
}

const MSG_COLS =
  'id, conversation_id, provider_message_id, direction, from_phone_app, sender_user_id, kind, body, media_url, media_path, media_mime, media_name, status, error, reply_to_provider_id, is_edited, is_deleted, created_at, ai_intent, ai_urgency';

// ---------------- Conversaciones
export async function listConversations(channelId) {
  const { data, error } = await supabase.rpc('wa_my_conversations', { p_channel: channelId || null, p_limit: 300 });
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function getConversation(id) {
  const { data } = await supabase.from('wa_conversations').select('*').eq('id', id).maybeSingle();
  return data;
}

export async function getLeadConversations(leadId) {
  const { data, error } = await supabase
    .from('wa_conversations')
    .select('*')
    .eq('lead_id', leadId)
    .order('last_message_at', { ascending: false, nullsFirst: false });
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function getMessages(conversationId, { before, limit = 60 } = {}) {
  let q = supabase.from('wa_messages').select(MSG_COLS).eq('conversation_id', conversationId);
  if (before) q = q.lt('created_at', before);
  const { data, error } = await q.order('created_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).reverse();
}

export async function markRead(conversationId) {
  await supabase.rpc('wa_mark_read', { p_conversation: conversationId });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('wa:read'));
}

// Leer más tarde (marca personal; se quita al abrir la conversación)
export async function setReadLater(conversationId, on) {
  const { error } = await supabase.rpc('wa_set_read_later', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(error.message);
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('wa:read'));
}

// "No necesita respuesta" (queda registro de quién y cuándo). on=false lo deshace.
export async function setNoReply(conversationId, on = true) {
  const { error } = await supabase.rpc('wa_set_no_reply', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(error.message);
}

// Editar un texto ya enviado (WhatsApp lo permite durante 15 minutos)
export const WA_EDIT_MINUTES = 15;
export function canEditWa(m, userId) {
  return (
    m.direction === 'out' &&
    m.sender_user_id === userId &&
    m.kind === 'text' &&
    m.provider_message_id &&
    m.status !== 'error' &&
    !m.is_deleted &&
    Date.now() - new Date(m.created_at).getTime() < WA_EDIT_MINUTES * 60_000
  );
}
export async function editMessage(messageId, text) {
  const { error } = await supabase.functions.invoke('whatsapp-send', { body: { action: 'edit', message_id: messageId, text } });
  if (error) throw new Error(await fnError(error, 'No se pudo editar el mensaje'));
}

export async function startConversation(leadId, channelId) {
  const { data, error } = await supabase.rpc('wa_start_conversation', { p_lead: leadId, p_channel: channelId });
  if (error) throw new Error(error.message);
  return data;
}

// ---------------- Envío
export function kindFromMime(mime = '') {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

// Nombre seguro para el almacenamiento: sin tildes ni símbolos y sin ".."
// (la seguridad rechaza rutas con "..", p. ej. "CMS..pdf" o "(...)")
function safeName(name = 'archivo') {
  const limpio = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w.\-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/_{2,}/g, '_')
    .replace(/^[._]+/, '')
    .slice(-80);
  return limpio || 'archivo';
}

export async function sendText(conversationId, text, replyTo) {
  const { data, error } = await supabase.functions.invoke('whatsapp-send', {
    body: { conversation_id: conversationId, text, reply_to: replyTo || undefined },
  });
  if (error) throw new Error(await fnError(error, 'No se pudo enviar el mensaje'));
  return data;
}

export async function sendFile(orgId, conversationId, file, caption, replyTo) {
  if (file.size > WA_MAX_BYTES) throw new Error(`"${file.name}" supera el límite de 10 MB de WhatsApp.`);
  let path = null;
  if (WA_R2) {
    try {
      path = await uploadR2(conversationId, file);
    } catch (e) {
      // Respaldo: si Cloudflare falla, se guarda en Supabase
      console.warn('[whatsapp] No se pudo subir a Cloudflare R2; se guardó en Supabase.', e?.message || e);
    }
  }
  if (!path) {
    path = `${orgId}/${conversationId}/${crypto.randomUUID()}-${safeName(file.name)}`;
    const up = await supabase.storage.from(BUCKET).upload(path, file, { contentType: file.type || undefined });
    if (up.error) throw new Error(up.error.message);
  }
  const { data, error } = await supabase.functions.invoke('whatsapp-send', {
    body: {
      conversation_id: conversationId,
      kind: kindFromMime(file.type),
      text: caption || undefined,
      media_path: path,
      media_mime: file.type || 'application/octet-stream',
      media_name: file.name,
      reply_to: replyTo || undefined,
    },
  });
  if (error) throw new Error(await fnError(error, 'No se pudo enviar el archivo'));
  // Wazzup no admite texto junto al archivo: el comentario va en otro mensaje
  if (caption) await sendText(conversationId, caption);
  return data;
}

// URL firmada (1 h) del archivo guardado, o la del proveedor mientras se copia
const cache = new Map();
export function useMediaUrl(message) {
  const key = message.media_path || message.media_url;
  const [url, setUrl] = useState(() => (key && cache.get(key)?.exp > Date.now() ? cache.get(key).url : null));
  useEffect(() => {
    let alive = true;
    if (!key) return undefined;
    if (!message.media_path) {
      setUrl(message.media_url);
      return undefined;
    }
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) {
      setUrl(hit.url);
      return undefined;
    }
    const p = message.media_path;
    const sign = isR2(p)
      ? filesFn({ action: 'sign', paths: [p] }).then((d) => d?.urls?.[p] ?? null).catch(() => null)
      : supabase.storage.from(BUCKET).createSignedUrl(p, 3600).then(({ data }) => data?.signedUrl ?? null);
    sign.then((u) => {
      if (!u) return;
      cache.set(key, { url: u, exp: Date.now() + 55 * 60_000 });
      if (alive) setUrl(u);
    });
    return () => {
      alive = false;
    };
  }, [key, message.media_path, message.media_url]);
  return url;
}

// ---------------- Configuración (administrador)
export async function integrationStatus() {
  const { data } = await supabase.rpc('wa_integration_status');
  return data;
}

export async function connectWazzup(apiKey) {
  const { data, error } = await supabase.functions.invoke('whatsapp-setup', { body: { action: 'connect', api_key: apiKey } });
  if (error) throw new Error(await fnError(error, 'No se pudo conectar Wazzup'));
  return data;
}

export async function syncWazzup() {
  const { data, error } = await supabase.functions.invoke('whatsapp-setup', { body: { action: 'sync' } });
  if (error) throw new Error(await fnError(error, 'No se pudo sincronizar'));
  return data;
}

export async function listChannels() {
  const { data, error } = await supabase.from('wa_channels').select('*').order('created_at');
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function updateChannel(id, patch) {
  const { error } = await supabase.from('wa_channels').update(patch).eq('id', id);
  if (error) throw new Error(error.message);
}

export async function listChannelUsers() {
  const { data } = await supabase.from('wa_channel_users').select('channel_id, user_id');
  return data ?? [];
}

export async function setChannelUser(channelId, userId, orgId, on) {
  const q = on
    ? supabase.from('wa_channel_users').insert({ channel_id: channelId, user_id: userId, organization_id: orgId })
    : supabase.from('wa_channel_users').delete().eq('channel_id', channelId).eq('user_id', userId);
  const { error } = await q;
  if (error && error.code !== '23505') throw new Error(error.message);
}

// ---------------- No leídos (menú)
// Una sola suscripción por pestaña, compartida por todos los componentes.
// El total se lee una vez (wa_unread_total, ahora liviano) y luego:
//  · llega un mensaje entrante (el servidor solo entrega los que puedo ver) → +1, sonido y aviso
//  · marco un chat como leído (evento "wa:read") → se vuelve a leer el total, una vez
// Sin sondeo: solo un respaldo cada 5 min si el canal se cae.
const waUnread = { key: null, total: 0, ch: null, status: 'CLOSED', subs: new Set(), timer: null, backup: null, fails: 0, loading: false };

function waUnreadSet(n) {
  if (n === waUnread.total) return;
  waUnread.total = n;
  waUnread.subs.forEach((s) => s(n));
}

async function waUnreadLoad() {
  if (waUnread.loading || !waUnread.key) return;
  waUnread.loading = true;
  try {
    const { data, error } = await supabase.rpc('wa_unread_total');
    if (!error) waUnreadSet(Number(data) || 0);
  } finally {
    waUnread.loading = false;
  }
}

// Varias lecturas seguidas = una sola consulta
function waUnreadLoadSoon() {
  clearTimeout(waUnread.timer);
  waUnread.timer = setTimeout(waUnreadLoad, 800);
}

function waUnreadConnect(key, orgId) {
  const channel = supabase
    .channel(`wa-unread-${key}-${Date.now()}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'wa_messages', filter: `organization_id=eq.${orgId}` }, (p) => {
      const m = p.new;
      if (m?.direction !== 'in') return;
      const viewing = document.visibilityState === 'visible' && window.__waOpenConversation === m.conversation_id;
      // Si lo estoy viendo, la pantalla lo marca leído y el total se vuelve a leer
      if (!viewing) waUnreadSet(waUnread.total + 1);
      playReceived('wa');
      if (!viewing && 'Notification' in window && Notification.permission === 'granted') {
        try {
          // silent: con "Silenciado" el aviso del sistema tampoco suena
          const n = new Notification('WhatsApp', { body: previewOf(m).slice(0, 120), tag: `wa-${m.conversation_id}`, silent: !isSoundOn('wa') });
          n.onclick = () => {
            window.focus();
            window.location.href = `/whatsapp?c=${m.conversation_id}`;
          };
        } catch {
          /* ignorado */
        }
      }
    })
    .subscribe((status) => {
      if (waUnread.ch !== channel) return;
      waUnread.status = status;
      if (status === 'SUBSCRIBED') {
        waUnread.fails = 0;
        waUnreadLoad(); // al conectar y al reconectar: total exacto
      }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        waUnread.fails += 1;
        const wait = Math.min(300000, 5000 * 2 ** Math.min(waUnread.fails - 1, 6));
        setTimeout(() => {
          if (waUnread.ch !== channel || !waUnread.subs.size) return;
          supabase.removeChannel(channel);
          waUnread.ch = null;
          waUnreadConnect(key, orgId);
        }, wait);
      }
    });
  waUnread.ch = channel;
}

const waOnRead = () => waUnreadLoadSoon();

export function useWaUnread(userId, orgId) {
  const [unread, setUnread] = useState(waUnread.total);

  useEffect(() => {
    if (!userId || !orgId) return undefined;
    const key = `${userId}:${orgId}`;
    if (waUnread.key !== key) {
      if (waUnread.ch) supabase.removeChannel(waUnread.ch);
      waUnread.ch = null;
      waUnread.key = key;
      waUnread.total = 0;
    }
    waUnread.subs.add(setUnread);
    setUnread(waUnread.total);
    if (waUnread.subs.size === 1) {
      window.addEventListener('wa:read', waOnRead);
      // Respaldo: solo si el canal está caído y la pestaña visible
      waUnread.backup = setInterval(() => {
        if (waUnread.status !== 'SUBSCRIBED' && document.visibilityState === 'visible') waUnreadLoad();
      }, 300000);
    }
    if (!waUnread.ch) {
      waUnread.status = 'CLOSED';
      waUnreadLoad();
      waUnreadConnect(key, orgId);
    }
    return () => {
      waUnread.subs.delete(setUnread);
      if (waUnread.subs.size) return;
      window.removeEventListener('wa:read', waOnRead);
      clearInterval(waUnread.backup);
      clearTimeout(waUnread.timer);
      const ch = waUnread.ch;
      waUnread.ch = null;
      waUnread.key = null;
      if (ch) supabase.removeChannel(ch);
    };
  }, [userId, orgId]);
  return unread;
}

export function previewOf(m) {
  switch (m?.kind) {
    case 'image':
      return `${m.body || 'Foto'}`;
    case 'video':
      return `${m.body || 'Video'}`;
    case 'audio':
      return 'Audio';
    case 'document':
      return `${m.body || m.media_name || 'Documento'}`;
    case 'missing_call':
      return 'Llamada perdida';
    case 'geo':
      return 'Ubicación';
    case 'vcard':
      return 'Contacto';
    default:
      return m?.body || '';
  }
}

export function formatChat(chatId) {
  const d = String(chatId || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) return `+1 (${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return `+${d}`;
}

// Ventana de chat de Wazzup (iFrame). conversationId → ese chat;
// global → bandeja completa (solo alcance de organización).
export async function getWazzupUrl({ conversationId, global } = {}) {
  const body = global ? { scope: 'global' } : { conversation_id: conversationId };
  const { data, error } = await supabase.functions.invoke('whatsapp-iframe', { body });
  if (error) throw new Error(await fnError(error, 'No se pudo abrir Wazzup'));
  return data.url;
}

// Modo de trabajo elegido por cada usuario: 'app' (plataforma) o 'wazzup'
export function useWaMode() {
  const [mode, setModeState] = useState('app');
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('wa_mode');
      if (saved === 'app' || saved === 'wazzup') setModeState(saved);
    } catch {
      /* sin almacenamiento: queda en 'app' */
    }
  }, []);
  const setMode = useCallback((m) => {
    setModeState(m);
    try {
      window.localStorage.setItem('wa_mode', m);
    } catch {
      /* ignorado */
    }
  }, []);
  return [mode, setMode];
}