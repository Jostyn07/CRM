'use client';
// Ruta: components/whatsapp/waThread.js
// Hilo de una conversación de WhatsApp: mensajes en vivo, estados
// (✓ enviado, ✓✓ entregado, ✓✓ azul leído), adjuntos, responder y
// escribir con emojis. Lo usan la bandeja y la ficha del lead.

import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '../../lib/supabase/client';
import { useSession } from '../../lib/auth/sessionContext';
import { trackEvent } from '../../lib/activity/tracker';
import { renderFormatted } from '../../lib/chat/format';
import { diaSeparador, hora } from '../../lib/chat/api';
import EmojiPicker from '../chat/emojiPicker';
import Icon, { IconText, StatusDot } from '../ui/icon';
import WaClientBar from '../clients/waClientBar';
import { INTENTS, URGENCY, aiReply } from '../../lib/ai/api';
import { WA_EDIT_MINUTES, WA_MAX_BYTES, canEditWa, editMessage, getMessages, markRead, previewOf, sendFile, sendText, useMediaUrl } from '../../lib/whatsapp/api';
import { playSent } from '../../lib/sounds';
import { addNote, getLeadTimeline } from '../../lib/tasks/api';
import FileDropZone from '../ui/fileDropZone';
import GrowTextarea from '../ui/growTextarea';
import ImageViewer from '../chat/imageViewer';

// La URL de la imagen para el visor (acepta mensajes vacíos)
const useWaUrl = (m) => useMediaUrl(m || {});

function Media({ m, onOpenImage }) {
  const url = useMediaUrl(m);
  if (!url) return <div style={{ width: 200, height: 110, borderRadius: 8, background: 'rgba(0,0,0,0.08)' }} />;
  if (m.kind === 'image')
    return (
      <img
        src={url}
        alt=""
        onClick={(e) => {
          e.stopPropagation();
          onOpenImage?.(m.id);
        }}
        style={{ display: 'block', maxWidth: 280, maxHeight: 320, borderRadius: 8, cursor: 'zoom-in' }}
      />
    );
  if (m.kind === 'video') return <video src={url} controls preload="metadata" style={{ display: 'block', maxWidth: 300, borderRadius: 8 }} />;
  if (m.kind === 'audio') return <audio src={url} controls preload="metadata" style={{ display: 'block', width: 260 }} />;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'inherit' }}>
      <Icon name="file-text" size={24} />
      <span style={{ textDecoration: 'underline' }}>{m.media_name || 'Documento'}</span>
    </a>
  );
}

function Ticks({ status, error }) {
  if (status === 'pending') return <Icon name="clock" size={14} title="Enviando…" style={{ verticalAlign: '-2px' }} />;
  if (status === 'error') return <span title={error || 'Error al enviar'} style={{ color: 'var(--color-danger, #dc2626)', display: 'inline-flex' }}><Icon name="triangle-alert" size={14} /></span>;
  if (status === 'read') return <span title="Leído" style={{ color: '#0ea5e9', display: 'inline-flex' }}><Icon name="check-check" size={14} /></span>;
  if (status === 'delivered') return <span title="Entregado" style={{ display: 'inline-flex' }}><Icon name="check-check" size={14} /></span>;
  return <span title="Enviado" style={{ display: 'inline-flex' }}><Icon name="check" size={14} /></span>;
}

export default function WaThread({ conversationId, orgId, userMap, canSend = true, height = '100%', leadId = null, contactName = 'Cliente', showClientBar = true }) {
  const { user, can } = useSession();
  const canAi = can('ai.reply');
  const [ai, setAi] = useState(null); // { loading, replies, error }
  const [messages, setMessages] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [text, setText] = useState('');
  const [files, setFiles] = useState([]);
  const [replyTo, setReplyTo] = useState(null);
  const [editing, setEditing] = useState(null); // { id, text, saving, error }
  const [viewer, setViewer] = useState(null); // id de la imagen abierta
  const [mode, setMode] = useState('msg'); // 'msg' = al cliente · 'note' = nota interna
  const [notes, setNotes] = useState([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [emoji, setEmoji] = useState(false);
  const endRef = useRef(null);
  const fileRef = useRef(null);
  const taRef = useRef(null);
  const stick = useRef(true);

  // Conversación abierta en este momento: evita que una respuesta lenta de
  // otra conversación se pinte aquí (mezcla de mensajes al cambiar rápido)
  const current = useRef(conversationId);
  current.current = conversationId;

  const load = useCallback(async () => {
    try {
      const msgs = await getMessages(conversationId);
      if (current.current !== conversationId) return;
      setMessages(msgs);
      setHasMore(msgs.length === 60);
      await markRead(conversationId);
    } catch (e) {
      setError(e.message);
    }
  }, [conversationId]);

  useEffect(() => {
    setMessages(null);
    setReplyTo(null);
    stick.current = true;
    window.__waOpenConversation = conversationId;
    load();
    const ch = supabase
      .channel(`wa-thread-${conversationId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'wa_messages', filter: `conversation_id=eq.${conversationId}` },
        (p) => {
          const m = p.new;
          if (!m?.id || m.conversation_id !== conversationId || current.current !== conversationId) return;
          setMessages((prev) => {
            const list = prev ?? [];
            const i = list.findIndex((x) => x.id === m.id);
            // Un UPDATE de un mensaje no cargado (p. ej. migración a R2) no se añade
            if (i === -1 && p.eventType !== 'INSERT') return prev;
            if (i === -1) return [...list, m].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            const next = list.slice();
            next[i] = { ...list[i], ...m };
            return next;
          });
          if (p.eventType === 'INSERT' && m.direction === 'in' && document.visibilityState === 'visible') markRead(conversationId);
        }
      )
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
      if (window.__waOpenConversation === conversationId) window.__waOpenConversation = null;
    };
  }, [conversationId, load]);

  // Notas internas del lead (solo las ve el equipo, nunca se envían al cliente)
  const loadNotes = useCallback(async () => {
    if (!leadId) return setNotes([]);
    try {
      const rows = await getLeadTimeline(leadId, 100);
      setNotes(rows.filter((r) => r.type === 'note_created' && r.body));
    } catch {
      setNotes([]);
    }
  }, [leadId]);
  useEffect(() => {
    setMode('msg');
    loadNotes();
  }, [loadNotes, conversationId]);

  useEffect(() => {
    if (stick.current) endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages?.length, notes.length]);

  async function older() {
    stick.current = false;
    const id = conversationId;
    const o = await getMessages(id, { before: messages[0].created_at });
    if (current.current !== id) return;
    setHasMore(o.length === 60);
    setMessages((prev) => [...o, ...prev]);
  }

  async function submitNote() {
    const body = text.trim();
    if (!body || !leadId || sending) return;
    setSending(true);
    setError(null);
    stick.current = true;
    try {
      await addNote(leadId, body);
      trackEvent('whatsapp.note', { entityType: 'wa_conversations', entityId: conversationId });
      setText('');
      await loadNotes();
    } catch (e) {
      setError(e.message);
    } finally {
      setSending(false);
    }
  }

  async function submit() {
    if (mode === 'note') return submitNote();
    const body = text.trim();
    if ((!body && !files.length) || sending) return;
    setSending(true);
    setError(null);
    stick.current = true;
    try {
      if (files.length) {
        for (let i = 0; i < files.length; i++) {
          await sendFile(orgId, conversationId, files[i], i === 0 ? body : '', i === 0 ? replyTo?.id : undefined);
        }
      } else {
        await sendText(conversationId, body, replyTo?.id);
      }
      playSent('wa');
      trackEvent('whatsapp.sent', { entityType: 'wa_conversations', entityId: conversationId, metadata: { files: files.length } });
      setText('');
      setFiles([]);
      setReplyTo(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setSending(false);
    }
  }

  function addFiles(list) {
    const ok = [];
    for (const f of list) {
      if (f.size > WA_MAX_BYTES) setError(`"${f.name}" supera el límite de 10 MB de WhatsApp.`);
      else if (!f.size) setError(`"${f.name}" está vacío o no se pudo leer. Si está en OneDrive o Google Drive, descárgalo primero.`);
      else ok.push(f);
    }
    if (ok.length) setFiles((p) => [...p, ...ok].slice(0, 5));
  }

  async function saveEdit() {
    const body = editing?.text?.trim();
    if (!body || editing.saving) return;
    setEditing((e) => ({ ...e, saving: true, error: null }));
    try {
      await editMessage(editing.id, body);
      setMessages((prev) => (prev ?? []).map((x) => (x.id === editing.id ? { ...x, body, is_edited: true } : x)));
      trackEvent('whatsapp.edited', { entityType: 'wa_messages', entityId: editing.id });
      setEditing(null);
    } catch (e) {
      setEditing((x) => ({ ...x, saving: false, error: e.message }));
    }
  }

  // Mensajes y notas internas, en orden
  const timeline = messages
    ? [
        ...messages.map((m) => ({ t: 'm', m, at: m.created_at })),
        ...notes.filter((n) => !messages.length || !hasMore || n.created_at >= messages[0].created_at).map((n) => ({ t: 'n', n, at: n.created_at })),
      ].sort((a, b) => new Date(a.at) - new Date(b.at))
    : [];

  const byProvider = Object.fromEntries((messages ?? []).filter((m) => m.provider_message_id).map((m) => [m.provider_message_id, m]));
  let lastDay = null;
  const iconBtn = { border: 'none', background: 'transparent', cursor: 'pointer', fontSize: '1.2rem', padding: '4px 6px', color: 'var(--color-text)' };

  return (
    <FileDropZone
      disabled={!canSend}
      hint="Máximo 10 MB por archivo (límite de WhatsApp)"
      onFiles={addFiles}
      style={{ display: 'flex', flexDirection: 'column', height, minHeight: 0 }}
    >
      {showClientBar && <WaClientBar conversationId={conversationId} />}
      <div
        className="wa-messages"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {hasMore && (
          <button className="btn btn-secondary" style={{ alignSelf: 'center' }} onClick={older}>
            Ver mensajes anteriores
          </button>
        )}
        {!messages ? (
          <p style={{ textAlign: 'center', fontSize: '0.85rem' }}>Cargando…</p>
        ) : messages.length === 0 && notes.length === 0 ? (
          <p style={{ textAlign: 'center', color: 'var(--color-text-muted)', fontSize: '0.85rem', marginTop: '2rem' }}>Aún no hay mensajes en esta conversación.</p>
        ) : (
          timeline.map((it) => {
            if (it.t === 'n') {
              const n = it.n;
              const nday = diaSeparador(n.created_at);
              const showNDay = nday !== lastDay;
              lastDay = nday;
              return (
                <div key={`n-${n.id}`} style={{ display: 'contents' }}>
                  {showNDay && <div className="wa-day"><span>{nday}</span></div>}
                  <div className="wa-note">
                    <div className="wa-note-head">
                      <Icon name="lock" size={12} /> Nota interna · {userMap[n.actor_id]?.name ?? 'Usuario'}
                    </div>
                    <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{n.body}</div>
                    <div className="wa-meta">{hora(n.created_at)}</div>
                  </div>
                </div>
              );
            }
            const m = it.m;
            const out = m.direction === 'out';
            const day = diaSeparador(m.created_at);
            const showDay = day !== lastDay;
            lastDay = day;
            const quoted = m.reply_to_provider_id ? byProvider[m.reply_to_provider_id] : null;
            return (
              <div key={m.id} style={{ display: 'contents' }}>
                {showDay && <div className="wa-day"><span>{day}</span></div>}
                <div
                  onDoubleClick={() => canSend && setReplyTo(m)}
                  title={canSend ? 'Doble clic para responder' : undefined}
                  className={`wa-bubble ${out ? 'out' : 'in'}${m.status === 'error' ? ' err' : ''}${m.kind === 'text' || !m.kind ? '' : ' media'}`}
                >
                  {quoted && (
                    <div style={{ borderLeft: '3px solid currentColor', opacity: 0.85, padding: '2px 8px', marginBottom: 4, fontSize: '0.78rem', background: 'rgba(0,0,0,0.08)', borderRadius: 6 }}>
                      {previewOf(quoted).slice(0, 80)}
                    </div>
                  )}
                  {(m.media_path || m.media_url) && <Media m={m} onOpenImage={setViewer} />}
                  {m.kind === 'missing_call' && <div><IconText name="phone-missed" size={16}>Llamada perdida de WhatsApp</IconText></div>}
                  {editing?.id === m.id ? (
                    <div style={{ display: 'grid', gap: 6, minWidth: 240 }}>
                      <textarea
                        className="input"
                        rows={2}
                        autoFocus
                        value={editing.text}
                        onChange={(e) => setEditing((x) => ({ ...x, text: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            saveEdit();
                          }
                          if (e.key === 'Escape') setEditing(null);
                        }}
                        style={{ color: 'var(--color-text)' }}
                      />
                      {editing.error && <div style={{ fontSize: '0.72rem' }}><IconText name="triangle-alert" size={12} gap={4}>{editing.error}</IconText></div>}
                      <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                        <button type="button" className="btn btn-secondary" onClick={() => setEditing(null)}>Cancelar</button>
                        <button type="button" className="btn btn-secondary" disabled={editing.saving} onClick={saveEdit}>
                          {editing.saving ? 'Guardando…' : 'Guardar'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    m.body && (
                      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: m.kind === 'text' ? 0 : '4px 6px 0' }}>
                        {m.is_deleted ? <em>Mensaje eliminado</em> : renderFormatted(m.body)}
                      </div>
                    )
                  )}
                  {!m.body && m.kind === 'unsupported' && <em style={{ opacity: 0.8 }}>Tipo de mensaje no compatible</em>}
                  <div style={{ fontSize: '0.66rem', opacity: 0.8, textAlign: 'right', marginTop: 2, display: 'flex', gap: 6, justifyContent: 'flex-end', padding: m.kind === 'text' ? 0 : '0 6px 2px' }}>
                    {!out && m.ai_intent && INTENTS[m.ai_intent] && m.ai_intent !== 'saludo' && m.ai_intent !== 'otro' && (
                      <span
                        title={`Clasificado por IA · urgencia ${URGENCY[m.ai_urgency] ?? ''}`}
                        style={{ padding: '0 6px', borderRadius: 999, color: '#fff', background: INTENTS[m.ai_intent].color, opacity: 0.9 }}
                      >
                        {m.ai_urgency === 'alta' ? <StatusDot color="#ef4444" size={7} style={{ marginRight: 4 }} /> : ''}
                        {INTENTS[m.ai_intent].label}
                      </span>
                    )}
                    {canSend && editing?.id !== m.id && canEditWa(m, user?.id) && (
                      <button
                        type="button"
                        title={`Editar (WhatsApp lo permite durante ${WA_EDIT_MINUTES} min)`}
                        onClick={() => setEditing({ id: m.id, text: m.body ?? '' })}
                        style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 'inherit' }}
                      >
                        <Icon name="pencil" size={11} /> Editar
                      </button>
                    )}
                    {m.is_edited && <span>editado</span>}
                    <span>{hora(m.created_at)}</span>
                    {out && <Ticks status={m.status} error={m.error} />}
                  </div>
                  {out && m.status === 'error' && m.error && <div style={{ fontSize: '0.7rem', marginTop: 2 }}><IconText name="triangle-alert" size={12} gap={4}>{m.error}</IconText></div>}
                </div>
                <div className={`wa-caption ${out ? 'out' : 'in'}`}>
                  {out
                    ? `${m.sender_user_id ? userMap[m.sender_user_id]?.name ?? 'Usuario' : 'Equipo'} · ${m.from_phone_app ? 'Desde celular' : 'Desde plataforma'}`
                    : `${contactName} · WhatsApp`}
                </div>
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      {canSend ? (
        <div className={`wa-composer${mode === 'note' ? ' note' : ''}`}>
          <div className="wa-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mode === 'msg'} className={mode === 'msg' ? 'on msg' : ''} onClick={() => setMode('msg')}>
              <Icon name="message-circle" size={15} /> Mensaje al cliente
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'note'}
              className={mode === 'note' ? 'on note' : ''}
              disabled={!leadId}
              title={leadId ? 'La nota queda en la ficha del lead; el cliente no la ve' : 'Esta conversación no tiene un lead vinculado'}
              onClick={() => setMode('note')}
            >
              <Icon name="lock" size={14} /> Nota interna <span className="wa-tab-hint">· Solo visible para el equipo</span>
            </button>
          </div>
          {mode === 'msg' && replyTo && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '4px 8px', marginBottom: 6, borderLeft: '3px solid #128C7E', background: 'var(--color-active-bg)', borderRadius: 6, fontSize: '0.8rem' }}>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>Respondiendo: {previewOf(replyTo)}</span>
              <button style={iconBtn} onClick={() => setReplyTo(null)}>
                ×
              </button>
            </div>
          )}
          {files.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              {files.map((f, i) => (
                <span key={i} style={{ fontSize: '0.75rem', padding: '3px 8px', borderRadius: 999, background: 'var(--color-active-bg)' }}>
                  <Icon name="paperclip" size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />{f.name}{' '}
                  <button style={{ ...iconBtn, fontSize: '0.8rem', padding: 0 }} onClick={() => setFiles((p) => p.filter((_, j) => j !== i))}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          {ai && (
            <div style={{ marginBottom: 6, padding: '6px 8px', borderRadius: 8, border: '1px solid #8b5cf6', background: 'var(--color-active-bg)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: 'var(--color-text-muted)', marginBottom: 4 }}>
                <IconText name="sparkles" size={14}>Respuestas sugeridas · elige una para editarla antes de enviar</IconText>
                <button style={{ ...iconBtn, fontSize: '0.8rem', padding: 0 }} onClick={() => setAi(null)}>
                  ×
                </button>
              </div>
              {ai.loading && <div style={{ fontSize: '0.82rem' }}>Pensando…</div>}
              {ai.error && <div style={{ fontSize: '0.82rem', color: 'var(--color-danger)' }}>{ai.error}</div>}
              {(ai.replies ?? []).map((r, i) => (
                <button
                  key={i}
                  onClick={() => {
                    setText(r);
                    setAi(null);
                    trackEvent('ai.reply_used', { entityType: 'wa_conversations', entityId: conversationId });
                    setTimeout(() => taRef.current?.focus(), 0);
                  }}
                  style={{ display: 'block', width: '100%', textAlign: 'left', margin: '4px 0', padding: '6px 8px', borderRadius: 8, border: '1px solid var(--color-border)', background: 'var(--color-bg, #fff)', color: 'var(--color-text)', fontSize: '0.84rem', cursor: 'pointer' }}
                >
                  {r}
                </button>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 4, alignItems: 'flex-end' }}>
            {canAi && mode === 'msg' && (
              <button
                style={iconBtn}
                title="Sugerir respuestas con IA (usa lo que escribiste como indicación)"
                disabled={ai?.loading}
                onClick={async () => {
                  setAi({ loading: true });
                  try {
                    const r = await aiReply(conversationId, text.trim() ? { instruction: text.trim() } : {});
                    setAi({ replies: r.replies ?? [] });
                  } catch (e) {
                    setAi({ error: e.message });
                  }
                }}
              >
                <Icon name="sparkles" size={18} />
              </button>
            )}
            <div style={{ position: 'relative' }}>
              <button style={iconBtn} title="Emojis" onClick={() => setEmoji((v) => !v)}>
                <Icon name="smile" size={18} />
              </button>
              {emoji && (
                <EmojiPicker
                  style={{ bottom: 42, left: 0 }}
                  onClose={() => setEmoji(false)}
                  onPick={(e) => {
                    const pos = taRef.current?.selectionStart ?? text.length;
                    setText(text.slice(0, pos) + e + text.slice(pos));
                  }}
                />
              )}
            </div>
            {mode === 'msg' && (
              <button style={iconBtn} title="Adjuntar (máx. 10 MB)" onClick={() => fileRef.current?.click()}>
                <Icon name="paperclip" size={18} />
              </button>
            )}
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                addFiles([...(e.target.files || [])]);
                e.target.value = '';
              }}
            />
            <GrowTextarea
              storageKey="wa"
              ref={taRef}
              className="input"
              placeholder={mode === 'note' ? 'Escribe una nota para el equipo (el cliente no la verá)…' : `Escribe un mensaje a ${contactName}…`}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => {
                const f = [...(e.clipboardData?.files || [])];
                if (f.length) {
                  e.preventDefault();
                  addFiles(f);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  submit();
                }
              }}
              style={{ flex: 1 }}
            />
            <button
              className={`wa-send${mode === 'note' ? ' note' : ''}`}
              title={sending ? 'Enviando…' : mode === 'note' ? 'Guardar nota' : 'Enviar mensaje (Enter)'}
              aria-label={mode === 'note' ? 'Guardar nota' : 'Enviar mensaje'}
              disabled={sending || (mode === 'note' ? !text.trim() : !text.trim() && !files.length)}
              onClick={submit}
            >
              <Icon name={mode === 'note' ? 'lock' : 'send'} size={20} style={sending ? { opacity: 0.5 } : undefined} />
            </button>
          </div>
          {error && <p style={{ color: 'var(--color-danger)', fontSize: '0.78rem', marginTop: 4 }}>{error}</p>}
          <div className="wa-hint">Enter para enviar · Shift + Enter para una nueva línea</div>
        </div>
      ) : (
        <p style={{ padding: '0.7rem 1rem', fontSize: '0.8rem', color: 'var(--color-text-muted)', borderTop: '1px solid var(--color-border)' }}>
          No tienes permiso para enviar mensajes en esta conversación.
        </p>
      )}
      {viewer && (
        <ImageViewer
          items={(messages ?? [])
            .filter((x) => x.kind === 'image' && (x.media_path || x.media_url) && !x.is_deleted)
            .map((x) => ({
              id: x.id,
              src: x,
              title: x.direction === 'out' ? (x.sender_user_id ? userMap[x.sender_user_id]?.name ?? 'Usuario' : 'Desde el celular') : 'Cliente',
              subtitle: `${new Date(x.created_at).toLocaleDateString('es-CO', { day: 'numeric', month: 'short' })} · ${hora(x.created_at)}`,
              caption: x.body,
            }))}
          startId={viewer}
          useUrl={useWaUrl}
          onClose={() => setViewer(null)}
        />
      )}
    </FileDropZone>
  );
}