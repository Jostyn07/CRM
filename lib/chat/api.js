// Ruta: lib/chat/api.js
// Chat interno 1 a 1 (Fase 4). Reglas en la base de datos: misma
// organización, edición del autor por 15 minutos, borrado del autor
// (queda "Mensaje eliminado"), auditoría registrada.

import { useEffect, useState } from 'react';
import { supabase } from '../supabase/client';
import { isSoundOn, playReceived } from '../sounds';

export const EDIT_MINUTES = 15;

function chatError(error) {
  if (!error) return null;
  const msg = error.message || String(error);
  if (error.code === '42501' && msg.includes('row-level')) return 'No tienes permiso para esta acción.';
  return msg;
}

export const MSG_COLS =
  'id, conversation_id, sender_id, kind, body, attachment_path, attachment_name, attachment_mime, attachment_size, duration_ms, reply_to_id, created_at, edited_at, forwarded, deleted_at, link, link_label';

// ---------------------------------------------------------------------------
// Tiempo real del chat (todo filtrado; nada de escuchar tablas completas):
//  · Canal del usuario: chat_members con user_id=eq.<yo>. Cada mensaje nuevo
//    sube mi contador unread_count de esa conversación; de ahí salen el total
//    del menú, el sonido y el aviso, sin consultar nada más.
//  · Canal de la conversación abierta: chat_messages con conversation_id=eq.<id>
//    (mensajes, ediciones y borrados entran directo a la lista, sin recargar).
// Una sola conexión de cada tipo por pestaña, compartida por todos los componentes.
const chatRt = {
  userId: null,
  userCh: null,
  userStatus: 'CLOSED',
  userFails: 0,
  convId: null,
  convCh: null,
  convStatus: 'CLOSED',
  convFails: 0,
  listeners: new Set(),
  verified: false,
  seen: new Map(),
};

// Contadores por conversación de este usuario: conv → { count, muted_until }
const chatCounters = { map: new Map(), total: 0, loaded: false, subs: new Set(), backup: null, loading: null };

function chatCountersCompute() {
  const now = Date.now();
  let n = 0;
  chatCounters.map.forEach((v) => {
    if (!v.count) return;
    if (v.muted_until && new Date(v.muted_until).getTime() > now) return;
    n += v.count;
  });
  if (n !== chatCounters.total) {
    chatCounters.total = n;
    chatCounters.subs.forEach((s) => s.onTotal?.(n));
  }
  // "(3) Xiris": se ve aunque estés en otra pestaña
  if (typeof document !== 'undefined') {
    const base = document.title.replace(/^\(\d+\+?\)\s*/, '');
    document.title = n > 0 ? `(${n > 99 ? '99+' : n}) ${base}` : base;
  }
}

// Carga los contadores (al conectar y como respaldo): una sola consulta liviana
export function chatCountersReload() {
  if (!chatRt.userId) return Promise.resolve();
  if (chatCounters.loading) return chatCounters.loading;
  const uid = chatRt.userId;
  chatCounters.loading = supabase
    .from('chat_members')
    .select('conversation_id, unread_count, muted_until')
    .eq('user_id', uid)
    .gt('unread_count', 0)
    .then(({ data, error }) => {
      if (error || chatRt.userId !== uid) return;
      // Conserva las filas silenciadas/sin pendientes ya conocidas (para el sonido)
      const next = new Map();
      (data ?? []).forEach((r) => next.set(r.conversation_id, { count: r.unread_count || 0, muted_until: r.muted_until }));
      chatCounters.map.forEach((v, k) => {
        if (!next.has(k)) next.set(k, { count: 0, muted_until: v.muted_until });
      });
      chatCounters.map = next;
      chatCounters.loaded = true;
      chatCountersCompute();
    })
    .finally(() => {
      chatCounters.loading = null;
    });
  return chatCounters.loading;
}

// Tras marcar un chat como leído: el contador baja al instante (el servidor lo confirma después)
export function chatCounterClear(conversationId) {
  const v = chatCounters.map.get(conversationId);
  if (v && v.count) {
    chatCounters.map.set(conversationId, { ...v, count: 0 });
    chatCountersCompute();
  }
}

function chatRtMember(payload) {
  const old = payload.old;
  if (payload.eventType === 'DELETE') {
    if (old?.conversation_id) chatCounters.map.delete(old.conversation_id);
    chatCountersCompute();
    chatRt.listeners.forEach((l) => l.onMember?.('DELETE', old));
    return;
  }
  const row = payload.new;
  if (!row?.conversation_id) return;
  const prev = chatCounters.map.get(row.conversation_id);
  const count = row.unread_count || 0;
  chatCounters.map.set(row.conversation_id, { count, muted_until: row.muted_until });
  chatCountersCompute();
  const before = prev ? prev.count : chatCounters.loaded ? 0 : null;
  const incoming = before !== null && count > before;
  const muted = !!row.muted_until && new Date(row.muted_until).getTime() > Date.now();
  chatRt.listeners.forEach((l) => {
    l.onMember?.(payload.eventType, row);
    if (incoming) l.onIncoming?.(row.conversation_id, { muted, count });
  });
}

function chatRtDeliver(type, m) {
  if (!m?.id) return;
  const key = `${type}:${m.id}:${m.edited_at ?? ''}:${m.deleted_at ?? ''}`;
  if (chatRt.seen.has(key)) return;
  chatRt.seen.set(key, Date.now());
  if (chatRt.seen.size > 500) chatRt.seen.delete(chatRt.seen.keys().next().value);
  chatRt.verified = true;
  chatRt.listeners.forEach((l) => l.onMessage?.(type, m));
}

const chatRtStatus = () => (chatRt.convId ? chatRt.convStatus : chatRt.userStatus);

function chatRtEmitStatus() {
  const s = chatRtStatus();
  chatRt.listeners.forEach((l) => l.onStatus?.(s));
}

function chatRtConnectUser(userId) {
  if (chatRt.userCh && chatRt.userId === userId) return;
  if (chatRt.userCh) supabase.removeChannel(chatRt.userCh);
  chatRt.userId = userId;
  chatCounters.map = new Map();
  chatCounters.total = 0;
  chatCounters.loaded = false;
  const channel = supabase
    .channel(`chat-user-${userId}-${Date.now()}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_members', filter: `user_id=eq.${userId}` }, chatRtMember)
    .subscribe((status) => {
      if (chatRt.userCh !== channel) return;
      chatRt.userStatus = status;
      chatRtEmitStatus();
      if (status === 'SUBSCRIBED') {
        chatRt.userFails = 0;
        // Al conectar (y al reconectar) se sincroniza el contador una vez
        chatCountersReload();
      }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        // Reintento espaciado: 5 s, 10 s, 20 s… hasta 5 min
        chatRt.userFails += 1;
        const wait = Math.min(300000, 5000 * 2 ** Math.min(chatRt.userFails - 1, 6));
        setTimeout(() => {
          if (chatRt.userCh !== channel || !chatRt.listeners.size) return;
          supabase.removeChannel(channel);
          chatRt.userCh = null;
          chatRtConnectUser(userId);
        }, wait);
      }
    });
  chatRt.userCh = channel;
}

function chatRtConnectConv(convId) {
  if (chatRt.convCh && chatRt.convId === convId) return;
  if (chatRt.convCh) {
    supabase.removeChannel(chatRt.convCh);
    chatRt.convCh = null;
  }
  chatRt.convId = convId;
  chatRt.convStatus = 'CLOSED';
  chatRt.verified = false;
  if (!convId) {
    chatRtEmitStatus();
    return;
  }
  const channel = supabase
    .channel(`chat-conv-${convId}-${Date.now()}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_messages', filter: `conversation_id=eq.${convId}` }, (payload) => {
      if (payload.eventType === 'DELETE') return;
      chatRtDeliver(payload.eventType, payload.new);
    })
    .subscribe((status) => {
      if (chatRt.convCh !== channel) return;
      chatRt.convStatus = status;
      chatRtEmitStatus();
      if (status === 'SUBSCRIBED') {
        chatRt.convFails = 0;
        // Conectado = confiable. Si la revisión de respaldo encuentra un
        // mensaje que no llegó por aquí, se vuelve a desconfiar (chatRealtimeMissed)
        chatRt.verified = true;
      }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        chatRt.convFails += 1;
        const wait = Math.min(300000, 5000 * 2 ** Math.min(chatRt.convFails - 1, 6));
        setTimeout(() => {
          if (chatRt.convCh !== channel || chatRt.convId !== convId) return;
          supabase.removeChannel(channel);
          chatRt.convCh = null;
          chatRtConnectConv(convId);
        }, wait);
      }
    });
  chatRt.convCh = channel;
}

// Escucha el chat. Devuelve la función para dejar de escuchar.
//  onMessage(tipo, mensaje): mensajes de la conversación abierta (watchConversation)
//  onStatus(estado): estado de la conexión que importa ahora
//  onMember(tipo, fila): cambios de mis membresías (chat nuevo, contador, silencio…)
//  onIncoming(conversationId, { muted, count }): llegó un mensaje a otra persona/chat mío
export function subscribeChat(userId, { onMessage, onStatus, onMember, onIncoming }) {
  const l = { onMessage, onStatus, onMember, onIncoming };
  chatRt.listeners.add(l);
  chatRtConnectUser(userId);
  if (chatRt.userCh) onStatus?.(chatRtStatus());
  return () => {
    chatRt.listeners.delete(l);
    setTimeout(() => {
      if (chatRt.listeners.size || !chatRt.userCh) return;
      const ch = chatRt.userCh;
      chatRt.userCh = null;
      chatRt.userId = null;
      chatRt.userStatus = 'CLOSED';
      supabase.removeChannel(ch);
      if (chatRt.convCh) {
        supabase.removeChannel(chatRt.convCh);
        chatRt.convCh = null;
        chatRt.convId = null;
      }
    }, 1000);
  };
}

// Conversación abierta: sus mensajes entran por tiempo real (filtrado por conversation_id).
// Llamar con el id al abrir un chat y con null al cerrarlo.
export function watchConversation(conversationId) {
  chatRtConnectConv(conversationId || null);
}

// ¿El tiempo real de lo que estoy viendo está conectado y entregando?
export const chatRealtimeVerified = () => chatRt.verified && chatRtStatus() === 'SUBSCRIBED';

// La revisión de respaldo encontró algo que el tiempo real no entregó
export function chatRealtimeMissed() {
  chatRt.verified = false;
}

// Contador del menú: lo comparten todos los componentes (una sola conexión)
function chatCountersSubscribe(userId, sub) {
  const unsubscribeRt = subscribeChat(userId, { onIncoming: sub.onIncoming, onStatus: () => {} });
  chatCounters.subs.add(sub);
  sub.onTotal?.(chatCounters.total);
  if (chatCounters.loaded) chatCountersCompute();
  if (!chatCounters.backup) {
    // Respaldo cada 5 min, solo si el canal está caído y la pestaña visible
    chatCounters.backup = setInterval(() => {
      if (chatRt.userStatus !== 'SUBSCRIBED' && document.visibilityState === 'visible') chatCountersReload();
      else chatCountersCompute(); // el silencio por tiempo vence solo
    }, 300000);
  }
  return () => {
    chatCounters.subs.delete(sub);
    unsubscribeRt();
    if (!chatCounters.subs.size) {
      clearInterval(chatCounters.backup);
      chatCounters.backup = null;
    }
  };
}

export async function openDirect(userId) {
  const { data, error } = await supabase.rpc('chat_open_direct', { p_user: userId });
  if (error) throw new Error(chatError(error));
  return data;
}

// Mis Notas (conversación privada; la crea si aún no existe)
export async function openNotes() {
  const { data, error } = await supabase.rpc('chat_open_notes');
  if (error) throw new Error(chatError(error));
  return data;
}

export async function listConversations() {
  const { data, error } = await supabase.rpc('chat_my_conversations');
  if (error) throw new Error(chatError(error));
  return data ?? [];
}

// Últimos mensajes (paginado hacia atrás con "before")
// "after": oculta lo anterior a "Borrar chat" (cleared_at)
export async function getMessages(conversationId, { before, after, limit = 50 } = {}) {
  let q = supabase.from('chat_messages').select(MSG_COLS).eq('conversation_id', conversationId);
  if (before) q = q.lt('created_at', before);
  if (after) q = q.gt('created_at', after);
  // Se pide uno de más para saber con certeza si hay mensajes anteriores
  const { data, error } = await q.order('created_at', { ascending: false }).order('id', { ascending: false }).limit(limit + 1);
  if (error) throw new Error(chatError(error));
  const rows = data ?? [];
  const page = rows.slice(0, limit).reverse();
  page.hasMore = rows.length > limit;
  return page;
}

// payload: { body, kind, attachment_path, attachment_name, attachment_mime, attachment_size, duration_ms, reply_to_id }
export async function sendMessage(conversationId, payload) {
  const row = typeof payload === 'string' ? { body: payload } : payload;
  // El id puede venir de la app (envío inmediato en pantalla); así el mensaje
  // que vuelve del servidor o del tiempo real reemplaza al provisional
  const { data, error } = await supabase
    .from('chat_messages')
    .insert({ conversation_id: conversationId, kind: 'text', ...row })
    .select(MSG_COLS)
    .single();
  if (error) {
    // Reintento de un envío que sí había llegado (id repetido): se devuelve el ya guardado
    if (error.code === '23505' && row.id) {
      const { data: ya } = await supabase.from('chat_messages').select(MSG_COLS).eq('id', row.id).maybeSingle();
      if (ya) return ya;
    }
    const e = new Error(chatError(error));
    e.code = error.code;
    e.status = error.status;
    throw e;
  }
  return data;
}

export async function editMessage(id, body) {
  const { data, error } = await supabase.from('chat_messages').update({ body }).eq('id', id).select(MSG_COLS).maybeSingle();
  if (error) throw new Error(chatError(error));
  if (!data) throw new Error('Solo el autor puede editar su mensaje.');
  return data;
}

// Borrar mi mensaje: los demás ven "Mensaje eliminado"
export async function deleteMessage(id) {
  const { error } = await supabase.rpc('chat_delete_message', { p_message: id });
  if (error) throw new Error(chatError(error));
}

// Leer más tarde (marca personal; se quita al abrir el chat)
export async function setReadLater(conversationId, on) {
  const { error } = await supabase.rpc('chat_set_read_later', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(chatError(error));
}

// Eliminar un grupo con todo su historial (solo administradores del grupo).
// Luego se borran sus archivos del almacenamiento.
export async function deleteGroup(conversationId) {
  const { data: paths, error } = await supabase.rpc('chat_delete_group', { p_conversation: conversationId });
  if (error) throw new Error(chatError(error));
  const list = (paths ?? []).filter((x) => !isR2(x));
  const enR2 = (paths ?? []).filter(isR2);
  if (enR2.length) await chatFilesFn({ action: 'delete', paths: enR2 }).catch(() => {});
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    const { error: e } = await supabase.storage.from('chat-files').remove(chunk);
    if (!e) await supabase.from('chat_deleted_files').delete().in('path', chunk);
  }
  return list.length + enR2.length;
}

// Archivar solo para mí (vuelve a la lista si llega un mensaje nuevo)
export async function setArchived(conversationId, on) {
  const { error } = await supabase.rpc('chat_set_archived', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(chatError(error));
}

// Archivar / reactivar un grupo para todos (administradores del grupo)
export async function setGroupArchived(conversationId, on) {
  const { error } = await supabase.rpc('chat_set_group_archived', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(chatError(error));
}

// Fijar / desfijar un chat (personal, máximo 5)
export async function setPinned(conversationId, on) {
  const { error } = await supabase.rpc('chat_set_pinned', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(chatError(error));
}

// Silenciar un chat o grupo (personal). until: Date/ISO, 'infinity' o null para quitar
export async function setMuted(conversationId, until) {
  const v = until == null ? null : until === 'infinity' ? 'infinity' : new Date(until).toISOString();
  const { error } = await supabase.rpc('chat_set_muted', { p_conversation: conversationId, p_until: v });
  if (error) throw new Error(chatError(error));
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('chat:muted'));
}

// "No necesita respuesta" en un chat directo (personal)
export async function setNoReply(conversationId, on = true) {
  const { error } = await supabase.rpc('chat_set_no_reply', { p_conversation: conversationId, p_on: on });
  if (error) throw new Error(chatError(error));
}

// Borrar chat solo para mí (oculta lo anterior)
export async function clearChat(conversationId) {
  const { error } = await supabase.rpc('chat_clear', { p_conversation: conversationId });
  if (error) throw new Error(chatError(error));
  chatCountersReload();
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('chat:read'));
}

export function canDeleteMessage(m, userId) {
  return m.sender_id === userId && m.kind !== 'system' && !m.deleted_at;
}

export async function markRead(conversationId) {
  // El contador del menú baja ya; el servidor solo escribe si había algo pendiente
  chatCounterClear(conversationId);
  await supabase.rpc('chat_mark_read', { p_conversation: conversationId });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('chat:read'));
}

export function canEditMessage(m, userId) {
  return (
    m.sender_id === userId &&
    !m.deleted_at &&
    !['system', 'sticker'].includes(m.kind) &&
    Date.now() - new Date(m.created_at).getTime() < EDIT_MINUTES * 60_000
  );
}

// ---------------- Grupos
export async function createGroup(title, memberIds) {
  const { data, error } = await supabase.rpc('chat_create_group', { p_title: title, p_members: memberIds });
  if (error) throw new Error(chatError(error));
  return data;
}
export async function addMembers(conversationId, memberIds) {
  const { error } = await supabase.rpc('chat_add_members', { p_conversation: conversationId, p_members: memberIds });
  if (error) throw new Error(chatError(error));
}
export async function removeMember(conversationId, userId) {
  const { error } = await supabase.rpc('chat_remove_member', { p_conversation: conversationId, p_user: userId });
  if (error) throw new Error(chatError(error));
}
export async function renameGroup(conversationId, title) {
  const { error } = await supabase.rpc('chat_rename_group', { p_conversation: conversationId, p_title: title });
  if (error) throw new Error(chatError(error));
}
export async function setGroupPhoto(conversationId, url) {
  const { error } = await supabase.rpc('chat_set_group_photo', { p_conversation: conversationId, p_url: url });
  if (error) throw new Error(chatError(error));
}
export async function setMemberRole(conversationId, userId, role) {
  const { error } = await supabase.rpc('chat_set_member_role', { p_conversation: conversationId, p_user: userId, p_role: role });
  if (error) throw new Error(chatError(error));
}
export async function groupMembers(conversationId) {
  const { data, error } = await supabase.rpc('chat_group_members', { p_conversation: conversationId });
  if (error) throw new Error(chatError(error));
  return data ?? [];
}

// ---------------- Archivos (bucket privado chat-files)
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const BUCKET = 'chat-files';

export function kindFromMime(mime = '') {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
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

// Archivos nuevos en Cloudflare R2 (activo por defecto; NEXT_PUBLIC_CHAT_FILES_R2=0 lo apaga).
// Sus rutas empiezan con "r2:"; los archivos anteriores siguen en Supabase hasta migrarlos.
export const CHAT_FILES_R2 = process.env.NEXT_PUBLIC_CHAT_FILES_R2 !== '0';
const isR2 = (p) => typeof p === 'string' && p.startsWith('r2:');

async function chatFilesFn(body) {
  const { data, error } = await supabase.functions.invoke('chat-files', { body });
  if (error) {
    let msg = error.message;
    try {
      msg = (await error.context?.json())?.error || msg;
    } catch {
      /* sin detalle */
    }
    throw new Error(msg);
  }
  return data;
}

async function uploadToR2(conversationId, file, name) {
  const { path, url } = await chatFilesFn({ action: 'upload', conversation_id: conversationId, name, mime: file.type, size: file.size });
  const res = await fetch(url, { method: 'PUT', body: file, headers: file.type ? { 'Content-Type': file.type } : {} });
  if (!res.ok) throw new Error(`No se pudo subir el archivo (${res.status}).`);
  return path;
}

export async function uploadChatFile(orgId, conversationId, file, fileName) {
  if (file.size > MAX_FILE_BYTES) throw new Error('El archivo supera el límite de 50 MB.');
  if (!file.size) throw new Error(`"${fileName || file.name}" está vacío o no se pudo leer. Si está en OneDrive o Google Drive, descárgalo primero al computador.`);
  const name = fileName || file.name || 'archivo';
  if (CHAT_FILES_R2) {
    try {
      return await uploadToR2(conversationId, file, name);
    } catch (e) {
      // Respaldo: si Cloudflare falla, el archivo se guarda en Supabase y el mensaje sale igual
      console.warn('[chat] No se pudo subir a Cloudflare R2; se guardó en Supabase.', e?.message || e);
    }
  }
  const path = `${orgId}/${conversationId}/${crypto.randomUUID()}-${safeName(name)}`;
  const { error } = await supabase.storage.from(BUCKET).upload(path, file, { contentType: file.type || undefined, upsert: false });
  if (error) throw new Error(error.message);
  return path;
}

// URLs firmadas con caché (1 hora)
const urlCache = new Map();
const urlPending = new Map();
export async function signedUrl(path) {
  if (!path) return null;
  const hit = urlCache.get(path);
  if (hit && hit.exp > Date.now()) return hit.url;
  if (urlPending.has(path)) return urlPending.get(path);
  if (isR2(path)) {
    const p = chatFilesFn({ action: 'sign', paths: [path] })
      .then((d) => {
        const u = d?.urls?.[path] ?? null;
        if (u) urlCache.set(path, { url: u, exp: Date.now() + 55 * 60_000 });
        return u;
      })
      .catch(() => null)
      .finally(() => urlPending.delete(path));
    urlPending.set(path, p);
    return p;
  }
  const p = supabase.storage
    .from(BUCKET)
    .createSignedUrl(path, 3600)
    .then(({ data, error }) => {
      if (error) return null;
      urlCache.set(path, { url: data.signedUrl, exp: Date.now() + 55 * 60_000 });
      return data.signedUrl;
    })
    .finally(() => urlPending.delete(path));
  urlPending.set(path, p);
  return p;
}

// Descarga un archivo del chat con su nombre original
export async function downloadChatFile(path, name) {
  const fileName = name || 'archivo';
  let url;
  if (isR2(path)) {
    const d = await chatFilesFn({ action: 'sign', paths: [path], download: { [path]: fileName } });
    url = d?.urls?.[path];
  } else {
    const { data } = await supabase.storage.from(BUCKET).createSignedUrl(path, 3600, { download: fileName });
    url = data?.signedUrl;
  }
  if (!url) throw new Error('No se pudo descargar el archivo.');
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Firma en una sola petición todos los archivos de una tanda de mensajes
// (antes era una petición por cada audio, imagen o archivo en pantalla)
export async function prefetchSignedUrls(paths) {
  const now = Date.now();
  const all = [...new Set((paths ?? []).filter((x) => x && !urlPending.has(x) && !(urlCache.get(x)?.exp > now)))];
  if (!all.length) return;
  // Archivos en R2: una sola petición a la función para todos
  const r2 = all.filter(isR2);
  if (r2.length) {
    const pr = chatFilesFn({ action: 'sign', paths: r2 })
      .then((d) => {
        Object.entries(d?.urls ?? {}).forEach(([k, u]) => urlCache.set(k, { url: u, exp: Date.now() + 55 * 60_000 }));
      })
      .catch(() => {});
    r2.forEach((x) => urlPending.set(x, pr.then(() => urlCache.get(x)?.url ?? null).finally(() => urlPending.delete(x))));
  }
  const todo = all.filter((x) => !isR2(x));
  if (!todo.length) return;
  const p = supabase.storage
    .from(BUCKET)
    .createSignedUrls(todo, 3600)
    .then(({ data }) => {
      (data ?? []).forEach((d) => {
        if (d?.signedUrl && d.path) urlCache.set(d.path, { url: d.signedUrl, exp: Date.now() + 55 * 60_000 });
      });
    })
    .catch(() => {});
  todo.forEach((x) => urlPending.set(x, p.then(() => urlCache.get(x)?.url ?? null).finally(() => urlPending.delete(x))));
  await p;
}

export function useSignedUrl(path) {
  const [url, setUrl] = useState(() => {
    const hit = path && urlCache.get(path);
    return hit && hit.exp > Date.now() ? hit.url : null;
  });
  useEffect(() => {
    let alive = true;
    if (path) signedUrl(path).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [path]);
  return url;
}

// ---------------- Stickers (colección personal)
export async function listStickers() {
  const { data, error } = await supabase.from('chat_stickers').select('id, path, mime, created_at').order('created_at', { ascending: false });
  if (error) throw new Error(chatError(error));
  return data ?? [];
}

// Reduce la imagen a máx. 512 px (WebP) para que los stickers pesen poco
async function toStickerBlob(fileOrBlob) {
  if ((fileOrBlob.type || '').includes('gif')) return fileOrBlob; // conserva la animación
  try {
    const bmp = await createImageBitmap(fileOrBlob);
    const scale = Math.min(1, 512 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.9));
    return blob || fileOrBlob;
  } catch {
    return fileOrBlob;
  }
}

export async function addSticker(orgId, userId, fileOrBlob) {
  const blob = await toStickerBlob(fileOrBlob);
  const ext = blob.type === 'image/gif' ? 'gif' : blob.type === 'image/webp' ? 'webp' : 'png';
  const path = `${orgId}/stickers/${userId}/${crypto.randomUUID()}.${ext}`;
  const up = await supabase.storage.from(BUCKET).upload(path, blob, { contentType: blob.type || 'image/webp' });
  if (up.error) throw new Error(up.error.message);
  const { data, error } = await supabase.from('chat_stickers').insert({ path, mime: blob.type }).select('id, path, mime, created_at').single();
  if (error) throw new Error(chatError(error));
  return data;
}

// Guardar como sticker una imagen/sticker recibido
export async function saveAsSticker(orgId, userId, path) {
  if (path.startsWith(`${orgId}/stickers/`)) {
    const { data, error } = await supabase.from('chat_stickers').insert({ path }).select('id, path, mime, created_at').single();
    if (error && error.code !== '23505') throw new Error(chatError(error));
    return data;
  }
  const url = await signedUrl(path);
  if (!url) throw new Error('No se pudo obtener la imagen.');
  // no-store: la copia que dejó el <img> en caché no trae cabeceras CORS
  const res = await fetch(url, { cache: 'no-store', mode: 'cors' });
  if (!res.ok) throw new Error(`No se pudo descargar la imagen (${res.status}).`);
  const blob = await res.blob();  return addSticker(orgId, userId, blob);
}

export async function removeSticker(id) {
  const { error } = await supabase.from('chat_stickers').delete().eq('id', id);
  if (error) throw new Error(chatError(error));
}

// ---------------- Visto (confirmación de lectura)
// Ya no hay una fila por mensaje leído: un mensaje está "visto" por una persona
// si su marca de lectura (chat_members.last_read_at) es posterior al mensaje.
// messages: [{ id, created_at }] de mis mensajes. Devuelve [{ message_id, user_id, read_at }].
export async function getMemberReads(conversationId) {
  const { data } = await supabase.from('chat_members').select('user_id, joined_at, last_read_at').eq('conversation_id', conversationId);
  return data ?? [];
}

export function readsFromMembers(messages, members, meId) {
  const rows = [];
  for (const m of messages) {
    const t = new Date(m.created_at).getTime();
    for (const mb of members) {
      if (mb.user_id === meId || !mb.last_read_at) continue;
      if (t < new Date(mb.joined_at).getTime()) continue;
      if (t <= new Date(mb.last_read_at).getTime()) rows.push({ message_id: m.id, user_id: mb.user_id, read_at: mb.last_read_at });
    }
  }
  return rows;
}

export async function getReads(messages, conversationId, meId) {
  if (!messages.length || !conversationId) return [];
  return readsFromMembers(messages, await getMemberReads(conversationId), meId);
}

// ---------------- Reacciones
export async function getReactions(messageIds) {
  if (!messageIds.length) return [];
  const { data } = await supabase.from('chat_reactions').select('message_id, user_id, emoji').in('message_id', messageIds);
  return data ?? [];
}
export async function toggleReaction(messageId, userId, emoji, has) {
  if (has) {
    await supabase.from('chat_reactions').delete().eq('message_id', messageId).eq('user_id', userId).eq('emoji', emoji);
  } else {
    const { error } = await supabase.from('chat_reactions').insert({ message_id: messageId, emoji });
    if (error && error.code !== '23505') throw new Error(chatError(error));
  }
}

export function fileSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function previewOf(m) {
  if (!m) return '';
  if (m.deleted_at) return 'Mensaje eliminado';
  switch (m.kind) {
    case 'image':
      return `${m.body || 'Foto'}`;
    case 'video':
      return `${m.body || 'Video'}`;
    case 'audio':
      return `${m.body || 'Audio'}`;
    case 'file':
      return `${m.body || m.attachment_name || 'Documento'}`;
    case 'sticker':
      return 'Sticker';
    default:
      return m.body || '';
  }
}

// ---------------- Auditoría (administradores)
export async function auditConversations(userId) {
  const { data, error } = await supabase.rpc('chat_audit_conversations', { p_user: userId || null });
  if (error) throw new Error(chatError(error));
  return data ?? [];
}

export async function auditMessages(conversationId) {
  const { data, error } = await supabase.rpc('chat_audit_messages', { p_conversation: conversationId });
  if (error) throw new Error(chatError(error));
  return data ?? [];
}

// ---------------- No leídos (menú) + aviso del navegador
// El total sale de los contadores del servidor (chat_members.unread_count) y se
// mantiene con el tiempo real filtrado por mi usuario: sin consultas repetidas.
export function useChatUnread(userId, { notify = true } = {}) {
  const [unread, setUnread] = useState(chatCounters.total);

  useEffect(() => {
    if (!userId) {
      setUnread(0);
      return undefined;
    }
    const onIncoming = async (conversationId, { muted }) => {
      // Chats silenciados: no suenan ni avisan
      if (muted) return;
      playReceived('chat');
      if (!notify) return;
      // Aviso solo si el usuario no está mirando ese chat
      const viewing =
        document.visibilityState === 'visible' &&
        window.location.pathname.startsWith('/comunicacion') &&
        window.__chatOpenConversation === conversationId;
      if (viewing || !('Notification' in window) || Notification.permission !== 'granted') return;
      try {
        // Un solo mensaje, solo cuando hay que avisar: el texto para la notificación
        const { data } = await supabase
          .from('chat_messages')
          .select('kind, body, attachment_name, deleted_at')
          .eq('conversation_id', conversationId)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (data?.kind === 'system') return;
        // silent: con "Silenciado" el aviso del sistema tampoco suena
        const n = new Notification('Nuevo mensaje', { body: previewOf(data).slice(0, 120), tag: conversationId, silent: !isSoundOn('chat') });
        n.onclick = () => {
          window.focus();
          window.location.href = `/comunicacion?c=${conversationId}`;
        };
      } catch {
        /* algunos navegadores no permiten Notification fuera de un service worker */
      }
    };
    const off = chatCountersSubscribe(userId, { onTotal: setUnread, onIncoming });
    const onVisible = () => {
      if (document.visibilityState === 'visible') chatCountersCompute();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      off();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [userId, notify]);

  return unread;
}

export function hora(iso) {
  return new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true });
}

export function fechaCorta(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const hoy = new Date();
  if (d.toDateString() === hoy.toDateString()) return hora(iso);
  const ayer = new Date(hoy);
  ayer.setDate(hoy.getDate() - 1);
  if (d.toDateString() === ayer.toDateString()) return 'Ayer';
  return d.toLocaleDateString('es-CO', { day: '2-digit', month: '2-digit' });
}

export function diaSeparador(iso) {
  const d = new Date(iso);
  const hoy = new Date();
  if (d.toDateString() === hoy.toDateString()) return 'Hoy';
  const ayer = new Date(hoy);
  ayer.setDate(hoy.getDate() - 1);
  if (d.toDateString() === ayer.toDateString()) return 'Ayer';
  return d.toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'long' });
}

// ---------------------------------------------------------------
// Reenviar un mensaje a otro chat (o a una persona: abre el chat 1 a 1)
// El archivo se copia a la carpeta del chat de destino.
// ---------------------------------------------------------------
export async function forwardMessage(m, { conversationId, userId }, orgId) {
  if (!m || m.kind === 'system' || m.kind === 'sticker') throw new Error('Este mensaje no se puede reenviar.');
  const conv = conversationId || (await openDirect(userId));
  let path = null;
  if (m.attachment_path && isR2(m.attachment_path)) {
    // En Cloudflare: se copia allá mismo, sin descargarlo
    const out = await chatFilesFn({
      action: 'copy',
      from: m.attachment_path,
      conversation_id: conv,
      name: m.attachment_name || m.attachment_path.split('/').pop(),
    });
    if (!out?.path) throw new Error('No se pudo copiar el archivo.');
    path = out.path;
  } else if (m.attachment_path) {
    const nombre = m.attachment_name || m.attachment_path.split('/').pop();
    // Archivo antiguo (Supabase): con R2 activo se baja una vez y se sube a R2
    if (CHAT_FILES_R2) {
      try {
        const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrl(m.attachment_path, 300);
        const blob = await (await fetch(signed.signedUrl)).blob();
        path = await uploadToR2(conv, new File([blob], nombre, { type: m.attachment_mime || blob.type }), nombre);
      } catch (e) {
        console.warn('[chat] No se pudo reenviar por R2; se copia en Supabase.', e?.message || e);
        path = null;
      }
    }
    if (!path) {
      path = `${orgId}/${conv}/${crypto.randomUUID()}-${safeName(nombre)}`;
      const { error } = await supabase.storage.from(BUCKET).copy(m.attachment_path, path);
      if (error) throw new Error(`No se pudo copiar el archivo: ${error.message}`);
    }
  }
  return sendMessage(conv, {
    kind: m.kind,
    body: m.body ?? null,
    attachment_path: path,
    attachment_name: m.attachment_name ?? null,
    attachment_mime: m.attachment_mime ?? null,
    attachment_size: m.attachment_size ?? null,
    duration_ms: m.duration_ms ?? null,
    forwarded_from: m.id,
  });
}

// ---------------- Mensajes fijados y buscador
export async function getPinned(conversationId) {
  const { data, error } = await supabase.rpc('chat_pinned', { p_conversation: conversationId });
  if (error) throw new Error(chatError(error));
  return data ?? [];
}
export async function pinMessage(messageId, on = true) {
  const { error } = await supabase.rpc('chat_pin_message', { p_message: messageId, p_on: on });
  if (error) throw new Error(chatError(error));
}
// Busca palabras en un chat (conversationId) o en todos mis chats (null)
export async function searchMessages(query, conversationId = null, limit = 50) {
  const { data, error } = await supabase.rpc('chat_search_messages', { p_query: query, p_conversation: conversationId, p_limit: limit });
  if (error) throw new Error(chatError(error));
  return data ?? [];
}