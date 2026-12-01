'use client';
// Ruta: app/comunicacion/app.js
// Chat interno (Fase 4): conversaciones 1 a 1 y grupos de la
// organización, en tiempo real. Texto con formato, emojis, stickers,
// imágenes, videos, audios/notas de voz, documentos, respuestas a
// mensajes y reacciones. El autor puede borrar sus mensajes; el texto se edita
// durante 15 minutos. Separado de la comunicación con clientes.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { supabase } from '../../lib/supabase/client';
import { useSession } from '../../lib/auth/sessionContext';
import { useOrgUsers } from '../../lib/tasks/useOrgUsers';
import { trackEvent } from '../../lib/activity/tracker';
import { getAvatarColors, getInitials } from '../../components/leads/avatarColor';
import Icon, { IconText } from '../../components/ui/icon';
import MessageBubble from '../../components/chat/messageBubble';
import Composer from '../../components/chat/composer';
import { CreateGroupDialog, GroupInfoDialog } from '../../components/chat/groupDialogs';
import ForwardDialog from '../../components/chat/forwardDialog';
import {
  EDIT_MINUTES, MSG_COLS, diaSeparador, hora, useSignedUrl, editMessage, fechaCorta, getMessages, getReactions, getMemberReads, groupMembers, kindFromMime,
  clearChat, deleteMessage, listConversations, listStickers, markRead, openDirect, openNotes, setPinned, setReadLater, saveAsSticker, sendMessage, toggleReaction, uploadChatFile,
  getPinned,
  subscribeChat,
  watchConversation,
  readsFromMembers,
  chatRealtimeVerified,
  prefetchSignedUrls,
  pinMessage,
  setMuted,
  deleteGroup,
  setArchived,
  setGroupArchived,
  searchMessages,
  chatRealtimeMissed,
} from '../../lib/chat/api';
import { playSent } from '../../lib/sounds';
import SoundToggle from '../../components/ui/soundToggle';
import CardMenu from '../../components/ui/cardMenu';
import ScanChatDialog from '../../components/tickets/scanChatDialog';
import { enqueue, onOutbox, outboxFor, retry as retryOutbox, discard as discardOutbox, outboxBusy } from '../../lib/chat/outbox';
import MuteDialog, { mutedLabel } from '../../components/chat/muteDialog';
import FileDropZone from '../../components/ui/fileDropZone';
import ImageViewer from '../../components/chat/imageViewer';
import { useTeamAvatars } from '../../lib/me/workspace';
import ProfileCard, { PhotoViewer } from '../../components/me/profileCard';

function Avatar({ name, size = 34, group, icon, src }) {
  const c = getAvatarColors(name);
  if (src) {
    return <img src={src} alt="" style={{ width: size, height: size, borderRadius: '50%', objectFit: 'cover', flexShrink: 0, display: 'block' }} />;
  }
  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        background: group || icon ? 'var(--color-active-bg)' : c.bg,
        color: group || icon ? 'var(--color-primary)' : c.color,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontWeight: 700,
        fontSize: group ? size * 0.5 : size * 0.34,
        flexShrink: 0,
      }}
    >
      {icon ? <Icon name={icon} size={Math.round(size * 0.5)} /> : group ? <Icon name="users" size={Math.round(size * 0.5)} /> : getInitials(name)}
    </div>
  );
}

export default function ComunicacionApp() {
  const { user, profile, can } = useSession();
  const [scanConv, setScanConv] = useState(null);
  const [muteConv, setMuteConv] = useState(null);
  const { users, userMap } = useOrgUsers();
  const router = useRouter();
  const searchParams = useSearchParams();
  const me = user?.id;
  const avatars = useTeamAvatars(!!me);
  const [profileUser, setProfileUser] = useState(null); // perfil abierto
  const [bigPhoto, setBigPhoto] = useState(null); // foto de grupo en grande
  const orgId = profile?.organization_id;

  const [conversations, setConversations] = useState(null);
  const [selectedId, setSelectedId] = useState(searchParams.get('c'));
  const [dropped, setDropped] = useState(null); // archivos soltados en el chat
  const convsRef = useRef([]);
  convsRef.current = conversations || [];
  const [messages, setMessages] = useState([]);
  // Último estado conocido de cada chat abierto: al volver a él se pinta al
  // instante mientras se traen los mensajes nuevos
  const msgCache = useRef(new Map());
  const messagesRef = useRef([]);
  const memberPtrs = useRef([]); // marcas de lectura de los miembros del chat abierto
  useEffect(() => {
    messagesRef.current = messages;
    const open = typeof window !== 'undefined' ? window.__chatOpenConversation : null;
    if (open && messages.length) msgCache.current.set(open, messages);
  }, [messages]);
  const [extraRefs, setExtraRefs] = useState({}); // mensajes citados que no están cargados
  const [reactions, setReactions] = useState({}); // id → [{user_id, emoji}]
  const [reads, setReads] = useState({}); // id → [{user_id, read_at}]
  const [members, setMembers] = useState([]); // [{user_id, joined_at}]
  const [hasMore, setHasMore] = useState(false);
  const [pinnedMsgs, setPinnedMsgs] = useState([]);
  const [pinIdx, setPinIdx] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQ, setFindQ] = useState('');
  const [findHits, setFindHits] = useState(null);
  const [msgHits, setMsgHits] = useState([]);
  const pendingJump = useRef(null);
  const [search, setSearch] = useState('');
  const [tab, setTab] = useState('all');
  const [showArchived, setShowArchived] = useState(false);
  const searchRef = useRef(null);
  const [error, setError] = useState(null);
  const [editId, setEditId] = useState(null);
  const [replyTo, setReplyTo] = useState(null);
  const [pendingOther, setPendingOther] = useState(null);
  const [newGroup, setNewGroup] = useState(false);
  const [groupInfo, setGroupInfo] = useState(false);
  const [lightbox, setLightbox] = useState(null);
  const [toast, setToast] = useState(null);
  const [forwardMsg, setForwardMsg] = useState(null);
  const [savedStickers, setSavedStickers] = useState(() => new Set());
  const [notifPerm, setNotifPerm] = useState(typeof Notification !== 'undefined' ? Notification.permission : 'denied');
  const [, setTick] = useState(0);
  const endRef = useRef(null);
  const stickToBottom = useRef(true);

  const loadConversations = useCallback(async () => {
    try {
      setConversations(await listConversations());
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  // Usuarios creados antes de las Notas: se crean la primera vez
  useEffect(() => {
    if (conversations && !conversations.some((c) => c.kind === 'notes')) {
      openNotes()
        .then(() => loadConversations())
        .catch(() => {});
    }
  }, [conversations, loadConversations]);

  // Stickers que ya tengo guardados (para marcar "Guardado")
  const loadSaved = useCallback(() => {
    listStickers()
      .then((list) => setSavedStickers(new Set(list.map((x) => x.path))))
      .catch(() => {});
  }, []);
  useEffect(() => {
    loadSaved();
  }, [loadSaved]);

  const loadReactions = useCallback(async (ids) => {
    const rows = await getReactions(ids);
    setReactions((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = [];
      for (const r of rows) (next[r.message_id] ||= []).push(r);
      return next;
    });
  }, []);

  // "Visto" de mis mensajes
  const loadReads = useCallback(
    async (msgs) => {
      const mineMsgs = msgs.filter((m) => m.sender_id === me && m.kind !== 'system');
      if (!mineMsgs.length) return;
      const mine = mineMsgs.map((m) => m.id);
      // "Visto" = marca de lectura de cada miembro (una consulta liviana por chat)
      const ptrs = await getMemberReads(mineMsgs[0].conversation_id);
      if (window.__chatOpenConversation && window.__chatOpenConversation !== mineMsgs[0].conversation_id) return;
      memberPtrs.current = ptrs;
      const rows = readsFromMembers(mineMsgs, ptrs, me);
      setReads((prev) => {
        const next = { ...prev };
        for (const id of mine) next[id] = [];
        for (const r of rows) next[r.message_id].push(r);
        return next;
      });
    },
    [me]
  );

  const loadMembers = useCallback(async (id) => {
    try {
      const list = await groupMembers(id);
      if (window.__chatOpenConversation === id) setMembers(list);
    } catch {
      setMembers([]);
    }
  }, []);

  // Citas de mensajes antiguos que no están en la página cargada
  const refsAsked = useRef(new Set());
  const ensureRefs = useCallback(async (msgs) => {
    const loaded = new Set(msgs.map((m) => m.id));
    const missing = [...new Set(msgs.map((m) => m.reply_to_id).filter((id) => id && !loaded.has(id) && !refsAsked.current.has(id)))];
    if (!missing.length) return;
    missing.forEach((id) => refsAsked.current.add(id));
    const { data } = await supabase.from('chat_messages').select(MSG_COLS).in('id', missing);
    if (data?.length) setExtraRefs((prev) => ({ ...prev, ...Object.fromEntries(data.map((m) => [m.id, m])) }));
  }, []);

  // Precarga: al pasar el mouse por un chat se traen sus mensajes, así al
  // hacer clic se ven al instante
  const prefetching = useRef(new Map());
  const prefetchConversation = useCallback((id) => {
    if (!id || id === window.__chatOpenConversation) return;
    const last = prefetching.current.get(id) ?? 0;
    if (msgCache.current.has(id) && Date.now() - last < 60_000) return;
    if (Date.now() - last < 15_000) return;
    prefetching.current.set(id, Date.now());
    const clearedAt = convsRef.current.find((x) => x.conversation_id === id)?.cleared_at;
    getMessages(id, { after: clearedAt || undefined })
      .then((msgs) => {
        if (window.__chatOpenConversation === id) return;
        msgCache.current.set(id, msgs);
        prefetchSignedUrls(msgs.map((x) => x.attachment_path));
      })
      .catch(() => prefetching.current.delete(id));
  }, []);

  const openConversation = useCallback(
    async (id) => {
      setSelectedId(id);
      setEditId(null);
      setReplyTo(null);
      setError(null);
      setReactions({});
      setReads({});
      memberPtrs.current = [];
      setMembers([]);
      setExtraRefs({});
      setPinnedMsgs([]);
      setFindOpen(false);
      setFindQ('');
      setFindHits(null);
      stickToBottom.current = true;
      window.__chatOpenConversation = id;
      const url = new URL(window.location.href);
      url.searchParams.set('c', id);
      window.history.replaceState(window.history.state, '', url.pathname + url.search);
      try {
        const clearedAt = convsRef.current.find((x) => x.conversation_id === id)?.cleared_at;
        const cached = msgCache.current.get(id);
        const base = (cached ?? []).filter((x) => !x._pending && !x._failed);
        const conCola = [...base, ...outboxFor(id).filter((t) => !base.some((x) => x.id === t.id))];
        messagesRef.current = conCola;
        setMessages(conCola);
        const msgs = await getMessages(id, { after: clearedAt || undefined });
        prefetchSignedUrls(msgs.map((x) => x.attachment_path));
        // Si mientras cargaba se abrió otro chat, esta respuesta se descarta
        if (window.__chatOpenConversation !== id) return;
        const enCurso = outboxFor(id).filter((t) => !msgs.some((x) => x.id === t.id));
        setMessages(enCurso.length ? [...msgs, ...enCurso] : msgs);
        setHasMore(msgs.hasMore);
        loadReactions(msgs.map((m) => m.id));
        loadReads(msgs);
        loadMembers(id);
        getPinned(id).then((p) => window.__chatOpenConversation === id && (setPinnedMsgs(p), setPinIdx(0))).catch(() => setPinnedMsgs([]));
        ensureRefs(msgs);
        markRead(id).then(loadConversations, () => {});
        trackEvent('chat.open', { entityType: 'chat_conversations', entityId: id });
      } catch (e) {
        setError(e.message);
      }
    },
    [router, loadConversations, loadReactions, loadReads, loadMembers, ensureRefs]
  );

  useEffect(() => {
    const initial = searchParams.get('c');
    if (initial) openConversation(initial);
    return () => {
      window.__chatOpenConversation = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Funciones que usa el tiempo real, siempre en su versión más reciente
  // (así la suscripción no se rehace en cada render y no se pierden mensajes)
  const rt = useRef({});
  rt.current = { loadConversations, loadReactions, loadMembers, ensureRefs };

  // Trae lo nuevo del chat abierto (respaldo si el tiempo real se cae)
  const catchUp = useCallback(async () => {
    const id = window.__chatOpenConversation;
    if (!id) return;
    const prev = messagesRef.current;
    const last = prev.length ? prev[prev.length - 1].created_at : null;
    if (!last) return;
    try {
      const nuevos = await getMessages(id, { after: last, limit: 50 });
      prefetchSignedUrls(nuevos.map((x) => x.attachment_path));
      if (window.__chatOpenConversation !== id || !nuevos.length) return;
      const have = new Set(messagesRef.current.map((x) => x.id));
      if (nuevos.some((n) => !have.has(n.id) && n.sender_id !== me) && chatRealtimeVerified()) chatRealtimeMissed();
      setMessages((cur) => {
        const ids = new Set(cur.map((x) => x.id));
        const add = nuevos.filter((n) => !ids.has(n.id));
        return add.length ? [...cur, ...add] : cur;
      });
      rt.current.ensureRefs(nuevos);
      if (nuevos.some((n) => n.sender_id !== me) && document.visibilityState === 'visible') await markRead(id);
      rt.current.loadConversations();
    } catch {
      /* se reintenta en el siguiente ciclo */
    }
  }, [me]);

  // Respaldo: solo si el tiempo real está caído (cada 8 s con la pestaña
  // visible); al volver a la pestaña, de inmediato
  const rtOk = useRef(false);
  useEffect(() => {
    if (!me) return undefined;
    // Sin canal confirmado: cada 8 s. Con canal: respaldo cada 5 min
    let n = 0;
    const t = setInterval(() => {
      n += 1;
      if (document.visibilityState !== 'visible') return;
      const ok = chatRealtimeVerified();
      // Sin tiempo real: el chat abierto cada 8 s y la lista cada 24 s.
      // Con tiempo real: solo una revisión de respaldo cada 5 minutos
      if (!ok ? n % 2 === 0 : n % 75 === 0) catchUp();
      if (!ok && n % 6 === 0) rt.current.loadConversations?.();
    }, 4000);
    const onFocus = () => catchUp();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(t);
      window.removeEventListener('focus', onFocus);
    };
  }, [me, catchUp]);

  // Tiempo real: mensajes y reacciones
  const [rtRetry, setRtRetry] = useState(0);
  useEffect(() => {
    if (!me) return undefined;
    // La lista se recarga una sola vez aunque lleguen varios mensajes seguidos
    let listTimer = null;
    const loadConversations = () => {
      clearTimeout(listTimer);
      listTimer = setTimeout(() => alive && rt.current.loadConversations(), 1500);
    };
    const loadReactions = (ids) => rt.current.loadReactions(ids);
    const loadMembers = (id) => rt.current.loadMembers(id);
    const ensureRefs = (msgs) => rt.current.ensureRefs(msgs);
    let retryTimer = null;
    let alive = true;
    // Mensajes: canal privado del usuario (llegan al instante)
    const unsubscribe = subscribeChat(me, {
      // Llegó un mensaje a otro chat mío / cambió mi lista (chat nuevo, me sacaron…)
      onIncoming: () => loadConversations(),
      onMember: (type) => {
        if (type === 'INSERT' || type === 'DELETE') loadConversations();
      },
      onStatus: (status) => {
        if (!alive) return;
        rtOk.current = status === 'SUBSCRIBED';
        if (status === 'SUBSCRIBED') catchUp();
      },
      onMessage: async (type, m) => {
        if (!alive) return;
        const payload = { eventType: type };
        const cleared = convsRef.current.find((x) => x.conversation_id === m?.conversation_id)?.cleared_at;
        if (m?.conversation_id && m.conversation_id === window.__chatOpenConversation && !(cleared && m.created_at <= cleared)) {
          setMessages((prev) => {
            const i = prev.findIndex((x) => x.id === m.id);
            // Una edición (UPDATE) de un mensaje que no está en pantalla no es un
            // mensaje nuevo: se ignora (p. ej. migración de adjuntos a R2).
            if (i === -1) return type === 'INSERT' ? [...prev, m] : prev;
            const next = prev.slice();
            next[i] = m;
            return next;
          });
          if (payload.eventType === 'INSERT' && m.reply_to_id) ensureRefs([m]);
          if (payload.eventType === 'INSERT' && m.kind === 'system') loadMembers(m.conversation_id);
          if (payload.eventType === 'INSERT' && m.sender_id !== me && document.visibilityState === 'visible') {
            await markRead(m.conversation_id);
          }
        }
        loadConversations();
      },
    });
    // Reacciones: canal aparte (si falla, no frena los mensajes)
    const channel = supabase
      .channel(`chat-extra-${me}-${Date.now()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_reactions' }, (payload) => {
        const id = payload.new?.message_id ?? payload.old?.message_id;
        // Solo si ese mensaje está en pantalla (las demás llegan al abrir el chat)
        if (id && messagesRef.current.some((x) => x.id === id)) loadReactions([id]);
      })
      .subscribe((status) => {
        if (!alive) return;
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => setRtRetry((n) => n + 1), Math.min(300000, 30000 * (rtRetry + 1)));
        }
      });
    const timer = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => {
      alive = false;
      rtOk.current = false;
      clearTimeout(retryTimer);
      clearTimeout(listTimer);
      unsubscribe();
      supabase.removeChannel(channel);
      clearInterval(timer);
    };
  }, [me, rtRetry, catchUp]);

  // Mensajes de la conversación abierta: canal filtrado por conversation_id
  useEffect(() => {
    if (!me) return undefined;
    watchConversation(selectedId || null);
    return () => watchConversation(null);
  }, [me, selectedId]);

  // Leídos (✓✓) y fijados: solo del chat abierto. Antes cada "leído" de
  // cualquier chat le llegaba a todos los miembros conectados y consumía la
  // mayor parte de la cuota de tiempo real.
  useEffect(() => {
    if (!me || !selectedId) return undefined;
    const filter = `conversation_id=eq.${selectedId}`;
    const ch = supabase
      .channel(`chat-open-${selectedId}-${Date.now()}`)
      // Marca de lectura de los demás miembros: pasa mis mensajes a "visto"
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chat_members', filter }, (payload) => {
        const r = payload.new;
        if (!r || r.user_id === me || !r.last_read_at || r.conversation_id !== window.__chatOpenConversation) return;
        const mias = messagesRef.current.filter((m) => m.sender_id === me && m.kind !== 'system');
        memberPtrs.current = [...memberPtrs.current.filter((x) => x.user_id !== r.user_id), r];
        const rows = readsFromMembers(mias, [r], me);
        if (!rows.length) return;
        setReads((prev) => {
          let next = prev;
          for (const row of rows) {
            if (!(row.message_id in prev)) continue; // no es un mensaje mío cargado
            if ((next[row.message_id] ?? []).some((x) => x.user_id === row.user_id)) continue;
            if (next === prev) next = { ...prev };
            next[row.message_id] = [...prev[row.message_id], row];
          }
          return next;
        });
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_pinned_messages', filter }, (payload) => {
        const cid = payload.new?.conversation_id ?? payload.old?.conversation_id;
        const open = window.__chatOpenConversation;
        if (open && (!cid || cid === open)) getPinned(open).then((p) => window.__chatOpenConversation === open && setPinnedMsgs(p)).catch(() => {});
      })
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [me, selectedId]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && window.__chatOpenConversation) {
        markRead(window.__chatOpenConversation).then(loadConversations);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [loadConversations]);

  useEffect(() => {
    if (stickToBottom.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, selectedId]);

  // Resultado del buscador de chats: al abrir la conversación, ir al mensaje
  useEffect(() => {
    const pj = pendingJump.current;
    if (!pj || pj.conv !== selectedId || !messages.length) return;
    pendingJump.current = null;
    setTimeout(() => jumpToMessage(pj.id), 150);
  }, [messages.length, selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Buscador dentro del chat
  useEffect(() => {
    if (!findOpen || !selectedId) return undefined;
    const q = findQ.trim();
    if (q.length < 2) {
      setFindHits(null);
      return undefined;
    }
    const t = setTimeout(() => {
      searchMessages(q, selectedId, 100).then(setFindHits).catch((e) => setError(e.message));
    }, 300);
    return () => clearTimeout(t);
  }, [findQ, findOpen, selectedId]);

  // Buscador de chats: también busca palabras dentro de los mensajes
  useEffect(() => {
    const q = search.trim();
    if (q.length < 3) {
      setMsgHits([]);
      return undefined;
    }
    const t = setTimeout(() => {
      searchMessages(q, null, 30).then(setMsgHits).catch(() => setMsgHits([]));
    }, 350);
    return () => clearTimeout(t);
  }, [search]);

  // Si me sacaron del grupo abierto, cerrarlo
  useEffect(() => {
    if (conversations && selectedId && !pendingOther && !conversations.some((c) => c.conversation_id === selectedId)) {
      const t = setTimeout(() => {
        setConversations((cs) => {
          if (cs && !cs.some((c) => c.conversation_id === window.__chatOpenConversation)) {
            setSelectedId(null);
            setMessages([]);
            window.__chatOpenConversation = null;
          }
          return cs;
        });
      }, 1500);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [conversations, selectedId, pendingOther]);

  async function startWith(userId) {
    setSearch('');
    try {
      const id = await openDirect(userId);
      setPendingOther(userId);
      trackEvent('chat.start', { entityType: 'chat_conversations', entityId: id, metadata: { with: userId } });
      await openConversation(id);
    } catch (e) {
      setError(e.message);
    }
  }

  const loadingOlder = useRef(false);
  const listRef = useRef(null);
  async function loadOlder() {
    if (!messages.length || loadingOlder.current) return;
    loadingOlder.current = true;
    stickToBottom.current = false;
    const el = listRef.current;
    const prevHeight = el ? el.scrollHeight : 0;
    try {
      const clearedAt = convsRef.current.find((x) => x.conversation_id === selectedId)?.cleared_at;
      const id = selectedId;
      const older = await getMessages(id, { before: messages[0].created_at, after: clearedAt || undefined });
      prefetchSignedUrls(older.map((x) => x.attachment_path));
      if (window.__chatOpenConversation !== id) return;
      setHasMore(older.hasMore);
      setMessages((prev) => [...older.filter((o) => !prev.some((p) => p.id === o.id)), ...prev]);
      loadReactions(older.map((m) => m.id));
      loadReads(older);
      ensureRefs(older);
      // Mantiene la vista en el mismo mensaje (no salta)
      requestAnimationFrame(() => {
        if (el) el.scrollTop += el.scrollHeight - prevHeight;
      });
    } catch (e) {
      setError(e.message);
    } finally {
      loadingOlder.current = false;
    }
  }

  const addLocal = (m) => {
    // Un envío lento no debe aparecer en otro chat que se abrió después
    if (m?.conversation_id && m.conversation_id !== window.__chatOpenConversation) return;
    stickToBottom.current = true;
    // Si ya me vieron (la marca de lectura llegó antes que la confirmación), queda visto
    const vistos = !m._pending && m.sender_id === me ? readsFromMembers([m], memberPtrs.current, me) : [];
    setReads((prev) => (m.id in prev && !vistos.length ? prev : { ...prev, [m.id]: vistos.length ? vistos : prev[m.id] ?? [] }));
    // Si ya estaba (provisional), se reemplaza por la versión del servidor
    setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev.map((x) => (x.id === m.id ? { ...m } : x)) : [...prev, m]));
  };

  // Envíos: todo pasa por la cola (lib/chat/outbox). Cada mensaje queda
  // atado al chat donde se dio "Enviar", aunque luego se cambie de chat.
  function handleSend({ text, files = [], replyTo: reply, sticker, durationMs, conversationId }) {
    const conv = conversationId ?? selectedId;
    if (!conv) return;
    const replyId = reply?.id ?? null;
    let items = [];
    if (sticker) {
      items = [{ kind: 'sticker', attachment_path: sticker.path, attachment_mime: sticker.mime, reply_to_id: replyId }];
      trackEvent('chat.sticker_sent', { entityType: 'chat_conversations', entityId: conv });
    } else if (files.length) {
      items = files.map((f, i) => ({ file: f, body: i === 0 && text ? text : null, duration_ms: durationMs ?? null, reply_to_id: i === 0 ? replyId : null }));
      trackEvent('chat.files_sent', { entityType: 'chat_conversations', entityId: conv, metadata: { count: files.length } });
    } else if (text) {
      items = [{ body: text, reply_to_id: replyId }];
    }
    if (!items.length) return;
    enqueue({ orgId, conversationId: conv, senderId: me, items });
    playSent('chat');
  }

  function retrySend(m) {
    retryOutbox(m.id);
  }

  function discardSend(m) {
    discardOutbox(m.id);
  }

  // Si hay envíos sin terminar, el navegador avisa antes de cerrar la pestaña
  useEffect(() => {
    const onBefore = (e) => {
      if (!outboxBusy()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBefore);
    return () => window.removeEventListener('beforeunload', onBefore);
  }, []);

  // Lo que pasa en la cola se refleja en el chat que corresponda
  useEffect(() => {
    return onOutbox(({ type, job, saved }) => {
      if (type === 'queued') addLocal(job.temp);
      else if (type === 'failed') setMessages((prev) => prev.map((x) => (x.id === job.id ? job.temp : x)));
      else if (type === 'discarded') setMessages((prev) => prev.filter((x) => x.id !== job.id));
      else if (type === 'sent') {
        addLocal(saved);
        // El chat de destino puede no estar abierto: se actualiza su copia guardada
        const cached = msgCache.current.get(job.conv);
        if (cached && job.conv !== window.__chatOpenConversation) {
          msgCache.current.set(job.conv, cached.map((x) => (x.id === saved.id ? saved : x)));
        }
        loadConversations();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadConversations]);

  async function handleEdit(id, text) {
    const body = text.trim();
    if (!body) return;
    try {
      const m = await editMessage(id, body);
      setMessages((prev) => prev.map((x) => (x.id === id ? m : x)));
      setEditId(null);
      trackEvent('chat.message_edited', { entityType: 'chat_messages', entityId: id });
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleDelete(m) {
    if (!window.confirm('¿Eliminar este mensaje? Los demás verán "Mensaje eliminado".')) return;
    try {
      await deleteMessage(m.id);
      setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, deleted_at: new Date().toISOString(), body: null, attachment_path: null } : x)));
      loadConversations();
      trackEvent('chat.message_deleted', { entityType: 'chat_messages', entityId: m.id });
    } catch (e) {
      setError(e.message);
    }
  }

  // Leer más tarde: se cierra el chat para que la marca no se quite al leer
  async function handleReadLater(c, on) {
    try {
      await setReadLater(c.conversation_id, on);
      if (on && c.conversation_id === selectedId) closeConversation();
      setToast(on ? 'Marcado para leer más tarde' : 'Quitado de leer más tarde');
      setTimeout(() => setToast(null), 2500);
      loadConversations();
    } catch (e) {
      setError(e.message);
    }
  }

  // Silenciar: no suena, no avisa y no suma al contador del menú
  async function handleMute(c, until) {
    try {
      await setMuted(c.conversation_id, until);
      setMuteConv(null);
      setToast(until ? 'Chat silenciado' : 'Se quitó el silencio');
      setTimeout(() => setToast(null), 2500);
      loadConversations();
    } catch (e) {
      setError(e.message);
    }
  }

  async function handlePin(c, on) {
    try {
      await setPinned(c.conversation_id, on);
      loadConversations();
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleArchive(c, on, forAll) {
    try {
      if (forAll) await setGroupArchived(c.conversation_id, on);
      else await setArchived(c.conversation_id, on);
      if (on && !forAll && c.conversation_id === selectedId) closeConversation();
      setToast(on ? (forAll ? 'Grupo archivado para todos' : 'Archivado') : forAll ? 'Grupo reactivado' : 'Desarchivado');
      setTimeout(() => setToast(null), 2500);
      loadConversations();
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleDeleteGroup(c) {
    if (!window.confirm(`¿Eliminar el grupo "${c.title}"? Se borra para todos los miembros, con todos sus mensajes y archivos. No se puede deshacer.`)) return;
    try {
      await deleteGroup(c.conversation_id);
      if (c.conversation_id === selectedId) closeConversation();
      msgCache.current.delete(c.conversation_id);
      setToast('Grupo eliminado');
      setTimeout(() => setToast(null), 2500);
      loadConversations();
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleClearChat(c) {
    if (!window.confirm('¿Borrar este chat? Se borra solo para ti; los demás lo seguirán viendo.')) return;
    try {
      await clearChat(c.conversation_id);
      if (c.conversation_id === selectedId) {
        if (c.kind === 'direct') closeConversation();
        else setMessages([]);
      }
      setToast('Chat borrado');
      setTimeout(() => setToast(null), 2500);
      loadConversations();
      trackEvent('chat.cleared', { entityType: 'chat_conversations', entityId: c.conversation_id });
    } catch (e) {
      setError(e.message);
    }
  }

  // Si el grupo abierto fue eliminado por un administrador, se cierra
  const openWasGroup = useRef(false);
  useEffect(() => {
    if (!conversations || !selectedId) return;
    const c = conversations.find((x) => x.conversation_id === selectedId);
    if (c) {
      openWasGroup.current = c.kind === 'group';
    } else if (openWasGroup.current) {
      openWasGroup.current = false;
      msgCache.current.delete(selectedId);
      closeConversation();
      setToast('Este grupo fue eliminado');
      setTimeout(() => setToast(null), 3000);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations, selectedId]);

  function closeConversation() {
    setSelectedId(null);
    setMessages([]);
    window.__chatOpenConversation = null;
    const url = new URL(window.location.href);
    url.searchParams.delete('c');
    window.history.replaceState(window.history.state, '', url.pathname + url.search);
  }

  async function handleReact(m, emoji, has) {
    try {
      await toggleReaction(m.id, me, emoji, has);
      loadReactions([m.id]);
    } catch (e) {
      setError(e.message);
    }
  }

  async function handleSaveSticker(m) {
    try {
      await saveAsSticker(orgId, me, m.attachment_path);
      setSavedStickers((prev) => new Set(prev).add(m.attachment_path));
      loadSaved();
      setToast('Guardado en tus stickers');
      setTimeout(() => setToast(null), 2500);
    } catch (e) {
      setError(e.message);
    }
  }

  function jumpTo(id) {
    const el = document.getElementById(`msg-${id}`);
    if (!el) return false;
    stickToBottom.current = false;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.animate?.([{ opacity: 0.35, transform: 'scale(0.98)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 900 });
    return true;
  }

  // Lleva a un mensaje aunque todavía no esté cargado (carga hacia atrás hasta encontrarlo)
  async function jumpToMessage(id) {
    if (jumpTo(id)) return;
    const convId = window.__chatOpenConversation;
    if (!convId) return;
    const clearedAt = convsRef.current.find((x) => x.conversation_id === convId)?.cleared_at;
    let before = messages[0]?.created_at;
    let acc = [];
    let more = hasMore;
    let found = false;
    try {
      for (let i = 0; i < 20 && before && more; i++) {
        const page = await getMessages(convId, { before, after: clearedAt || undefined, limit: 100 });
        if (window.__chatOpenConversation !== convId) return;
        acc = [...page, ...acc];
        more = page.hasMore;
        if (page.some((x) => x.id === id)) {
          found = true;
          break;
        }
        before = page[0]?.created_at;
      }
    } catch (e) {
      setError(e.message);
      return;
    }
    if (acc.length) {
      stickToBottom.current = false;
      setHasMore(more);
      setMessages((prev) => [...acc.filter((o) => !prev.some((p) => p.id === o.id)), ...prev]);
      loadReactions(acc.map((x) => x.id));
      loadReads(acc);
      ensureRefs(acc);
    }
    if (!found) {
      setToast('Ese mensaje es muy antiguo o ya no está disponible');
      setTimeout(() => setToast(null), 2500);
      return;
    }
    setTimeout(() => jumpTo(id), 120);
  }

  async function handlePinMessage(m, on) {
    try {
      await pinMessage(m.id, on);
      const p = await getPinned(m.conversation_id);
      setPinnedMsgs(p);
      setPinIdx(0);
    } catch (e) {
      setError(e.message);
    }
  }

  async function enableNotifications() {
    if (typeof Notification === 'undefined') return;
    setNotifPerm(await Notification.requestPermission());
  }

  const conv = conversations?.find((c) => c.conversation_id === selectedId);
  const isGroup = conv?.kind === 'group';
  const isNotes = conv?.kind === 'notes';
  const otherId = conv?.other_user_id ?? (conv ? null : pendingOther);
  const title = isNotes ? 'Notas' : isGroup ? conv.title : userMap[otherId]?.name ?? (otherId ? 'Usuario' : '');
  const nameOf = (c) => (c.kind === 'notes' ? 'Notas' : c.kind === 'group' ? c.title : userMap[c.other_user_id]?.name ?? 'Usuario');
  // Ícono: Notas, grupo General, grupo de sucursal
  const photoOf = (c) => (c?.kind === 'group' ? c.photo_url || null : c?.kind === 'direct' ? avatars[c.other_user_id] || null : null);
  const iconOf = (c) => (c?.kind === 'notes' ? 'notebook-pen' : c?.system_key === 'org' ? 'building-2' : c?.system_key ? 'map-pin' : null);

  const q = search.trim().toLowerCase();
  const results = useMemo(
    () => (q ? users.filter((u) => u.id !== me && `${u.name} ${u.email}`.toLowerCase().includes(q)).slice(0, 8) : []),
    [q, users, me]
  );
  const convMatches = useMemo(
    () =>
      q.length >= 2 && conversations
        ? conversations
            .filter((c) => c.kind === 'group' && String(nameOf(c) || '').toLowerCase().includes(q))
            .slice(0, 6)
        : [],
    [q, conversations, userMap] // eslint-disable-line react-hooks/exhaustive-deps
  );
  const byId = useMemo(() => ({ ...extraRefs, ...Object.fromEntries(messages.map((m) => [m.id, m])) }), [messages, extraRefs]);

  if (!profile) return null;

  let lastDay = null;
  let lastSender = null;

  const initials = (n) =>
    String(n || '')
      .replace(/[^\p{L}\s]/gu, ' ')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase())
      .join('') || '?';
  const exit = () => {
    let back = '/dashboard';
    try {
      const saved = sessionStorage.getItem('xiris.lastPath');
      // Nunca volver a una pantalla completa (evita que la X "no haga nada")
      if (saved && !/^\/(comunicacion|whatsapp)(\/|\?|$)/.test(saved)) back = saved;
    } catch {}
    router.push(back);
  };
  // Cada pestaña muestra cuántas conversaciones tienen mensajes sin leer
  const sinLeer = (c) => (Number(c.unread) || 0) > 0 && !c.muted_until && !c.archived;
  const archivados = (conversations ?? []).filter((c) => c.archived);
  const tabCount = {
    all: (conversations ?? []).filter(sinLeer).length,
    chats: (conversations ?? []).filter((c) => c.kind !== 'group' && sinLeer(c)).length,
    groups: (conversations ?? []).filter((c) => c.kind === 'group' && sinLeer(c)).length,
    saved: (conversations ?? []).filter((c) => c.read_later).length,
  };
  const visibles = (conversations ?? []).filter((c) =>
    showArchived ? c.archived : c.archived ? false : tab === 'all' ? true : tab === 'groups' ? c.kind === 'group' : tab === 'saved' ? c.read_later : c.kind !== 'group'
  );

  return (
    <main className="cm-page">
      <header className="wa-topbar">
        <div className="wa-topbar-brand">
          <button type="button" className="fs-menu-btn" onClick={() => window.dispatchEvent(new CustomEvent('xiris:sidebar'))} title="Menú" aria-label="Abrir menú">
            <Icon name="menu" size={18} />
          </button>
          <span className="wa-topbar-logo">
            <Icon name="message-square" size={18} />
          </span>
          <strong>Comunicación interna</strong>
          <span className="wa-topbar-sep" />
          <span className="wa-topbar-sub">Equipo</span>
        </div>
        <div className="wa-page-tools">
          <SoundToggle channel="chat" />
          {notifPerm === 'default' && (
            <button className="btn btn-secondary" onClick={enableNotifications}>
              <IconText name="bell" size={16}>Activar avisos</IconText>
            </button>
          )}
          <span className="wa-topbar-avatar" title={profile.full_name || ''} style={avatars[me] ? { overflow: 'hidden', padding: 0 } : undefined}>
            {avatars[me] ? <img src={avatars[me]} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : initials(profile.full_name)}
          </span>
          <button type="button" className="wa-topbar-close" onClick={exit} title="Salir de Comunicación interna" aria-label="Salir">
            <Icon name="x" size={20} />
          </button>
        </div>
      </header>

      <div className="cm-layout">
        {/* Lista */}
        <section className="card cm-list">
          <div className="cm-list-top">
            <div className="cm-list-titlebar">
              <strong className="cm-list-title">Conversaciones</strong>
              <CardMenu
                items={[
                  { label: 'Nuevo chat', onClick: () => searchRef.current?.focus() },
                  { label: 'Crear grupo', onClick: () => setNewGroup(true) },
                ]}
              />
            </div>
            <div className="cm-search">
              <Icon name="search" size={16} />
              <input ref={searchRef} placeholder="Buscar compañero para escribirle…" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            {q && results.length === 0 && msgHits.length === 0 && convMatches.length === 0 && <p className="cm-muted" style={{ marginTop: 6 }}>Sin resultados.</p>}
            {(results.length > 0 || convMatches.length > 0 || msgHits.length > 0) && (
              <div className="card cm-results cm-msg-results">
                {results.length > 0 && <div className="cm-results-title">Personas</div>}
                {results.map((u) => (
                  <button key={u.id} onClick={() => startWith(u.id)} className="cm-result">
                    <Avatar name={u.name} size={26} src={avatars[u.id]} />
                    <span>{u.name}</span>
                  </button>
                ))}
                {convMatches.length > 0 && <div className="cm-results-title">Grupos</div>}
                {convMatches.map((c) => (
                  <button key={c.conversation_id} className="cm-result" onClick={() => { setSearch(''); openConversation(c.conversation_id); }}>
                    <Avatar name={nameOf(c)} size={26} group={c.kind === 'group'} icon={iconOf(c)} src={photoOf(c)} />
                    <span>{nameOf(c)}</span>
                  </button>
                ))}
                {msgHits.length > 0 && <div className="cm-results-title">Mensajes</div>}
                {msgHits.map((h) => {
                  const c = conversations?.find((x) => x.conversation_id === h.conversation_id);
                  return (
                    <button
                      key={h.message_id}
                      className="cm-result cm-msg-hit"
                      onClick={() => {
                        setSearch('');
                        if (h.conversation_id === selectedId) {
                          jumpToMessage(h.message_id);
                        } else {
                          pendingJump.current = { conv: h.conversation_id, id: h.message_id };
                          openConversation(h.conversation_id);
                        }
                      }}
                    >
                      <span className="cm-msg-hit-top">
                        <strong>{c ? nameOf(c) : 'Chat'}</strong>
                        <small>{fechaCorta(h.created_at)}</small>
                      </span>
                      <span className="cm-msg-hit-text">
                        {(userMap[h.sender_id]?.name ?? '').split(' ')[0]}
                        {h.sender_id ? ': ' : ''}
                        <Highlight text={h.body} q={search.trim()} />
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="cm-tabs" role="tablist">
              {[
                ['all', 'Todos'],
                ['chats', 'Chats'],
                ['groups', 'Grupos'],
                ['saved', 'Guardados'],
              ].map(([k, l]) => (
                <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
                  {l}
                  {tabCount[k] > 0 && <span title={k === 'saved' ? 'Guardadas para leer más tarde' : 'Conversaciones con mensajes sin leer'}>{tabCount[k]}</span>}
                </button>
              ))}
            </div>
          </div>

          <div className="cm-items">
            {showArchived ? (
              <button type="button" className="cm-archived-row" onClick={() => setShowArchived(false)}>
                <Icon name="arrow-left" size={16} /> Archivados
                <span>{archivados.length}</span>
              </button>
            ) : (
              archivados.length > 0 && (
                <button type="button" className="cm-archived-row" onClick={() => setShowArchived(true)}>
                  <Icon name="archive" size={16} /> Archivados
                  <span>{archivados.length}</span>
                </button>
              )
            )}
            {!conversations ? (
              <p className="cm-muted" style={{ padding: '1rem' }}>Cargando…</p>
            ) : visibles.length === 0 ? (
              <p className="cm-muted" style={{ padding: '1rem' }}>
                {showArchived ? 'No tienes conversaciones archivadas.' : tab === 'saved' ? 'No tienes conversaciones guardadas para leer más tarde.' : tab === 'groups' ? 'Aún no perteneces a ningún grupo.' : 'Busca a un compañero arriba o crea un grupo para empezar.'}
              </p>
            ) : (
              visibles.map((c) => {
                const name = nameOf(c);
                const active = c.conversation_id === selectedId;
                const unread = Number(c.unread) || 0;
                const who = c.last_sender_id === me ? 'Tú: ' : c.kind === 'group' && c.last_sender_id ? `${(userMap[c.last_sender_id]?.name ?? '').split(' ')[0]}: ` : '';
                return (
                  <button
                    key={c.conversation_id}
                    onClick={() => openConversation(c.conversation_id)}
                    onMouseEnter={() => prefetchConversation(c.conversation_id)}
                    onFocus={() => prefetchConversation(c.conversation_id)}
                    onTouchStart={() => prefetchConversation(c.conversation_id)}
                    className={`cm-item${active ? ' active' : ''}${unread ? ' unread' : ''}`}>
                    <Avatar name={name} size={46} group={c.kind === 'group'} icon={iconOf(c)} src={photoOf(c)} />
                    <div className="cm-item-body">
                      <div className="cm-item-row">
                        <span className="cm-item-name">
                          {c.pinned_at && <Icon name="pin" size={12} style={{ color: '#c99a3d', marginRight: 4, verticalAlign: '-1px' }} title="Fijado" />}
                          {name}
                        </span>
                        <span className="cm-item-time">{fechaCorta(c.last_message_at)}</span>
                      </div>
                      <div className="cm-item-row">
                        <span className="cm-item-prev">
                          {c.kind === 'notes' && !c.last_message_preview ? 'Solo tú puedes ver tus notas' : (
                            <>
                              {c.kind === 'notes' ? '' : who}
                              {c.last_message_preview}
                            </>
                          )}
                        </span>
                        {c.muted_until && <Icon name="bell-off" size={13} style={{ color: 'var(--color-text-muted)', flexShrink: 0 }} title={mutedLabel(c.muted_until)} />}
                        {c.read_later && <Icon name="bookmark" size={13} style={{ color: '#c99a3d', flexShrink: 0 }} title="Leer más tarde" />}
                        {unread > 0 && <span className={`cm-unread${c.muted_until ? ' silenced' : ''}`}>{unread}</span>}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
          <footer className="cm-list-foot">
            <Icon name="arrow-up-down" size={13} /> Ordenadas por actividad reciente
          </footer>
        </section>

        {/* Hilo (se pueden soltar archivos en cualquier parte) */}
        <FileDropZone
          disabled={!selectedId}
          hint="Máximo 50 MB por archivo"
          onFiles={(files) => setDropped({ files, n: Date.now() })}
          className="card cm-thread"
        >
          {!selectedId ? (
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--color-text-muted)', fontSize: '0.9rem', padding: '1rem', textAlign: 'center' }}>
              Elige una conversación, busca a un compañero o crea un grupo.
            </div>
          ) : (
            <>
              <div className="cm-thread-head">
                {title && (
                  <button
                    type="button"
                    className="cm-head-avatar"
                    title={isGroup ? 'Ver foto del grupo' : isNotes ? undefined : 'Ver perfil'}
                    disabled={isNotes || (isGroup && !conv?.photo_url)}
                    onClick={() => (isGroup ? setBigPhoto({ src: conv.photo_url, title: conv.title }) : otherId && setProfileUser(otherId))}
                  >
                    <Avatar name={title} size={48} group={isGroup} icon={iconOf(conv)} src={conv ? photoOf(conv) : avatars[otherId]} />
                  </button>
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  {!isGroup && !isNotes && otherId ? (
                    <button type="button" className="cm-head-name" onClick={() => setProfileUser(otherId)} title="Ver perfil">
                      {title}
                    </button>
                  ) : (
                    <strong style={{ fontSize: '1rem' }}>{title}</strong>
                  )}
                  {!isGroup && !isNotes && <div className="cm-muted">Conversación interna</div>}
                  {isGroup && (
                    <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)' }}>
                      {conv.member_count} miembros{conv.system_key ? ' · grupo automático' : ''}
                    </div>
                  )}
                  {isNotes && (
                    <div style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
                      <Icon name="lock" size={12} /> Privado: solo tú puedes ver tus notas
                    </div>
                  )}
                </div>
                {isGroup && (
                  <button className="cm-chip" onClick={() => setGroupInfo(true)}>
                    Info del grupo
                  </button>
                )}
                {conv && (
                  <button
                    className={`cm-find-btn${findOpen ? ' on' : ''}`}
                    title="Buscar en este chat"
                    onClick={() => {
                      setFindOpen((v) => !v);
                      setFindQ('');
                      setFindHits(null);
                    }}
                  >
                    <Icon name="search" size={17} />
                  </button>
                )}
                {conv && (
                  <CardMenu
                    items={[
                      conv.pinned_at
                        ? { label: 'Desfijar chat', onClick: () => handlePin(conv, false) }
                        : { label: 'Fijar chat', onClick: () => handlePin(conv, true) },
                      conv.muted_until
                        ? { label: 'Quitar silencio', onClick: () => handleMute(conv, null) }
                        : { label: 'Silenciar…', onClick: () => setMuteConv(conv) },
                      conv.read_later
                        ? { label: 'Quitar de leer más tarde', onClick: () => handleReadLater(conv, false) }
                        : { label: 'Marcar para leer más tarde', onClick: () => handleReadLater(conv, true) },
                      ...(can?.('tickets.scan_chat') && !isNotes ? [{ label: 'Revisar chat completo con IA (tickets)', onClick: () => setScanConv(conv) }] : []),
                      ...(!conv.group_archived_at && !isNotes
                        ? [
                            conv.archived
                              ? { label: 'Desarchivar', onClick: () => handleArchive(conv, false, false) }
                              : { label: isGroup ? 'Archivar para mí' : 'Archivar chat', onClick: () => handleArchive(conv, true, false) },
                          ]
                        : []),
                      ...(conv.kind === 'group' && !conv.system_key && conv.my_role === 'admin'
                        ? [
                            conv.group_archived_at
                              ? { label: 'Reactivar grupo', onClick: () => handleArchive(conv, false, true) }
                              : { label: 'Archivar grupo para todos', onClick: () => handleArchive(conv, true, true) },
                            { label: 'Eliminar grupo', danger: true, onClick: () => handleDeleteGroup(conv) },
                          ]
                        : []),
                      { label: 'Borrar chat', danger: true, onClick: () => handleClearChat(conv) },
                    ]}
                  />
                )}
              </div>

              {findOpen && (
                <div className="cm-find">
                  <div className="cm-find-input">
                    <Icon name="search" size={15} />
                    <input autoFocus placeholder="Buscar palabras en este chat…" value={findQ} onChange={(e) => setFindQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setFindOpen(false)} />
                    {findHits && <small>{findHits.length === 100 ? '100+' : findHits.length} resultado(s)</small>}
                    <button className="cm-find-x" onClick={() => setFindOpen(false)} title="Cerrar">
                      <Icon name="x" size={15} />
                    </button>
                  </div>
                  {findHits && findHits.length > 0 && (
                    <ul className="cm-find-list">
                      {findHits.map((h) => (
                        <li key={h.message_id}>
                          <button onClick={() => jumpToMessage(h.message_id)}>
                            <span className="cm-msg-hit-top">
                              <strong>{h.sender_id === me ? 'Tú' : userMap[h.sender_id]?.name ?? 'Usuario'}</strong>
                              <small>
                                {fechaCorta(h.created_at) === hora(h.created_at) ? hora(h.created_at) : `${fechaCorta(h.created_at)} · ${hora(h.created_at)}`}
                              </small>
                            </span>
                            <span className="cm-msg-hit-text">
                              <Highlight text={h.body} q={findQ.trim()} />
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {findHits && findHits.length === 0 && <p className="cm-muted" style={{ margin: '6px 4px' }}>No hay mensajes con esas palabras.</p>}
                </div>
              )}

              <div
                style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: '0.8rem 1.4rem', display: 'flex', flexDirection: 'column', gap: 6 }}
                ref={listRef}
                data-chat-scroll
                onScroll={(e) => {
                  const el = e.currentTarget;
                  stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                  // Al llegar arriba se cargan solos los mensajes anteriores
                  if (el.scrollTop < 60 && hasMore) loadOlder();
                }}
              >
                {pinnedMsgs.length > 0 && (
                  <div className="cm-pinned">
                    <button
                      className="cm-pinned-main"
                      title="Ir al mensaje fijado"
                      onClick={() => {
                        const pm = pinnedMsgs[pinIdx % pinnedMsgs.length];
                        jumpToMessage(pm.message_id);
                        setPinIdx((x) => (x + 1) % pinnedMsgs.length);
                      }}
                    >
                      <Icon name="pin" size={14} />
                      <span className="cm-pinned-bars" aria-hidden="true">
                        {pinnedMsgs.map((_, i) => (
                          <i key={i} className={i === pinIdx % pinnedMsgs.length ? 'on' : ''} />
                        ))}
                      </span>
                      <span className="cm-pinned-text">
                        <small>
                          Mensaje fijado{pinnedMsgs.length > 1 ? ` ${(pinIdx % pinnedMsgs.length) + 1} de ${pinnedMsgs.length}` : ''} ·{' '}
                          {userMap[pinnedMsgs[pinIdx % pinnedMsgs.length].sender_id]?.name ?? 'Usuario'}
                        </small>
                        <span>
                          {pinnedMsgs[pinIdx % pinnedMsgs.length].body ||
                            `[${pinnedMsgs[pinIdx % pinnedMsgs.length].attachment_name || pinnedMsgs[pinIdx % pinnedMsgs.length].kind}]`}
                        </span>
                      </span>
                    </button>
                    <button className="cm-pinned-x" title="Desfijar" onClick={() => handlePinMessage({ id: pinnedMsgs[pinIdx % pinnedMsgs.length].message_id, conversation_id: selectedId }, false)}>
                      <Icon name="x" size={14} />
                    </button>
                  </div>
                )}
                {hasMore && (
                  <button className="btn btn-secondary" style={{ alignSelf: 'center', marginBottom: 8 }} onClick={loadOlder}>
                    Ver mensajes anteriores
                  </button>
                )}
                {messages.length === 0 && (
                  <p style={{ textAlign: 'center', color: 'var(--color-text-muted)', fontSize: '0.85rem', marginTop: '2rem' }}>Escribe el primer mensaje.</p>
                )}
                {messages.map((m) => {
                  const day = diaSeparador(m.created_at);
                  const showDay = day !== lastDay;
                  const showSender = isGroup && (showDay || lastSender !== m.sender_id) && m.kind !== 'system';
                  lastDay = day;
                  lastSender = m.kind === 'system' ? null : m.sender_id;
                  return (
                    <div key={m.id} style={{ display: 'contents' }}>
                      {showDay && (
                        <div style={{ alignSelf: 'center', fontSize: '0.72rem', color: 'var(--color-text-muted)', margin: '0.5rem 0', textTransform: 'capitalize' }}>{day}</div>
                      )}
                      <MessageBubble
                        m={m}
                        me={me}
                        onRetry={retrySend}
                        onDiscard={discardSend}
                        userMap={userMap}
                        avatars={avatars}
                        onOpenProfile={setProfileUser}
                        showSender={showSender}
                        replyTo={m.reply_to_id ? byId[m.reply_to_id] : null}
                        reactions={reactions[m.id]}
                        editing={editId === m.id}
                        onReply={setReplyTo}
                        onReact={handleReact}
                        onStartEdit={(msg) => setEditId(msg.id)}
                        onCancelEdit={() => setEditId(null)}
                        onSaveEdit={handleEdit}
                        onDelete={handleDelete}
                        onSaveSticker={handleSaveSticker}
                        onForward={setForwardMsg}
                        stickerSaved={savedStickers.has(m.attachment_path)}
                        isGroup={isGroup}
                        readInfo={
                          m.sender_id === me && m.kind !== 'system'
                            ? {
                                recipients: members
                                  .filter((x) => x.user_id !== me && new Date(x.joined_at) <= new Date(m.created_at))
                                  .map((x) => x.user_id),
                                reads: reads[m.id] ?? [],
                              }
                            : null
                        }
                        onJumpTo={jumpToMessage}
                        pinned={pinnedMsgs.some((p) => p.message_id === m.id)}
                        onPin={isNotes ? undefined : handlePinMessage}
                        onOpenImage={(m) => setLightbox(m.id)}
                      />
                    </div>
                  );
                })}
                <div ref={endRef} />
              </div>

              {error && <p style={{ color: 'var(--color-danger)', fontSize: '0.82rem', padding: '0 1rem' }}>{error}</p>}
              {conv?.group_archived_at ? (
                <div className="cm-archived-bar">
                  <Icon name="archive" size={16} />
                  <span>Grupo archivado</span>
                  {conv.my_role === 'admin' && !conv.system_key && (
                    <button type="button" className="btn btn-secondary" onClick={() => handleArchive(conv, false, true)}>
                      Reactivar grupo
                    </button>
                  )}
                </div>
              ) : (
                <Composer
                  conversationId={selectedId}
                  orgId={orgId}
                  userId={me}
                  userMap={userMap}
                  replyTo={replyTo}
                  onCancelReply={() => setReplyTo(null)}
                  onSend={handleSend}
                  droppedFiles={dropped}
                  help={`Formato: *negrita*, _cursiva_, ++subrayado++, ~tachado~. Puedes arrastrar o pegar archivos (máx. 50 MB). Puedes eliminar tus mensajes (los demás verán "Mensaje eliminado") y editarlos durante ${EDIT_MINUTES} minutos. Los administradores pueden revisar las conversaciones.`}
                />
              )}
            </>
          )}
        </FileDropZone>
      </div>

      {toast && (
        <div style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', background: 'rgba(0,0,0,0.8)', color: '#fff', padding: '8px 16px', borderRadius: 999, fontSize: '0.85rem', zIndex: 60 }}>
          {toast}
        </div>
      )}

      <CreateGroupDialog
        open={newGroup}
        onClose={() => setNewGroup(false)}
        users={users}
        me={me}
        onCreated={async (id) => {
          setNewGroup(false);
          trackEvent('chat.group_created', { entityType: 'chat_conversations', entityId: id });
          await loadConversations();
          openConversation(id);
        }}
      />
      <GroupInfoDialog
        open={groupInfo}
        onClose={() => setGroupInfo(false)}
        conversation={conv}
        users={users}
        userMap={userMap}
        me={me}
        onChanged={loadConversations}
        onLeft={() => {
          setGroupInfo(false);
          setSelectedId(null);
          setMessages([]);
          window.__chatOpenConversation = null;
          loadConversations();
        }}
      />
      <ForwardDialog
        message={forwardMsg}
        onClose={() => setForwardMsg(null)}
        conversations={conversations}
        users={users}
        userMap={userMap}
        me={me}
        orgId={orgId}
        onDone={(n) => {
          playSent('chat');
          trackEvent('chat.forward', { entityType: 'chat_messages', entityId: forwardMsg?.id, metadata: { targets: n } });
          setForwardMsg(null);
          setToast(n > 1 ? `Reenviado a ${n} chats` : 'Reenviado');
          setTimeout(() => setToast(null), 2500);
          loadConversations();
        }}
      />
      {muteConv && <MuteDialog conv={muteConv} onClose={() => setMuteConv(null)} onPick={(until) => handleMute(muteConv, until)} />}
      {scanConv && <ScanChatDialog conversationId={scanConv.conversation_id} onClose={() => setScanConv(null)} />}
      <ProfileCard
        userId={profileUser}
        fallbackName={userMap[profileUser]?.name}
        onClose={() => setProfileUser(null)}
        onMessage={
          profileUser && profileUser !== me
            ? (id) => {
                setProfileUser(null);
                startWith(id);
              }
            : null
        }
      />
      {bigPhoto && <PhotoViewer src={bigPhoto.src} title={bigPhoto.title} onClose={() => setBigPhoto(null)} />}
      {lightbox && (
        <ImageViewer
          items={messages
            .filter((x) => x.kind === 'image' && x.attachment_path && !x.deleted_at)
            .map((x) => ({
              id: x.id,
              src: x.attachment_path,
              title: x.sender_id === me ? 'Tú' : userMap[x.sender_id]?.name ?? 'Usuario',
              subtitle: `${new Date(x.created_at).toLocaleDateString('es-CO', { day: 'numeric', month: 'short' })} · ${hora(x.created_at)}`,
              caption: x.body,
            }))}
          startId={lightbox}
          useUrl={useSignedUrl}
          onClose={() => setLightbox(null)}
        />
      )}
    </main>
  );
}

// Resalta las palabras buscadas dentro de un texto
function Highlight({ text, q }) {
  const t = String(text || '');
  const needle = String(q || '').trim();
  if (needle.length < 2) return t;
  const parts = [];
  const lower = t.toLowerCase();
  const n = needle.toLowerCase();
  let i = 0;
  let k = lower.indexOf(n);
  // Muestra el texto alrededor de la primera coincidencia
  let startAt = 0;
  if (k > 60) {
    startAt = k - 40;
    parts.push('…');
  }
  i = startAt;
  while (k !== -1 && parts.length < 40) {
    if (k > i) parts.push(t.slice(i, k));
    parts.push(<mark key={k}>{t.slice(k, k + n.length)}</mark>);
    i = k + n.length;
    k = lower.indexOf(n, i);
  }
  parts.push(t.slice(i));
  return <>{parts}</>;
}