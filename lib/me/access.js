'use client';
// Ruta: lib/me/access.js
// Registro de accesos (equipo, navegador, IP) y verificación de que la
// sesión siga abierta en el servidor (si un administrador la cerró).

import { supabase } from '../supabase/client';

const CLIENT_KEY = 'xiris.client_id';
const LAST_KEY = 'xiris.access_logged_at';

export function clientId() {
  try {
    let id = localStorage.getItem(CLIENT_KEY);
    if (!id) {
      id = (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`).slice(0, 64);
      localStorage.setItem(CLIENT_KEY, id);
    }
    return id;
  } catch {
    return 'sin-almacenamiento';
  }
}

export function describeUA(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  const s = ua || '';
  const device = /iPad|Tablet/i.test(s) ? 'Tableta' : /Mobi|Android|iPhone/i.test(s) ? 'Celular' : 'Computador';
  const browser = /Edg\//.test(s)
    ? 'Edge'
    : /OPR\//.test(s)
      ? 'Opera'
      : /Chrome\//.test(s)
        ? 'Chrome'
        : /Firefox\//.test(s)
          ? 'Firefox'
          : /Safari\//.test(s)
            ? 'Safari'
            : 'Otro navegador';
  const os = /Windows/.test(s)
    ? 'Windows'
    : /iPhone|iPad|iOS/.test(s)
      ? 'iOS'
      : /Mac OS X/.test(s)
        ? 'macOS'
        : /Android/.test(s)
          ? 'Android'
          : /Linux/.test(s)
            ? 'Linux'
            : 'Otro sistema';
  return { device, browser, os };
}

// Registra este equipo (al entrar y luego como máximo cada 10 minutos)
export async function logAccess({ login = false } = {}) {
  try {
    const last = Number(localStorage.getItem(LAST_KEY) || 0);
    if (!login && Date.now() - last < 10 * 60 * 1000) return;
    localStorage.setItem(LAST_KEY, String(Date.now()));
  } catch {}
  const { device, browser, os } = describeUA();
  await supabase
    .rpc('log_my_access', {
      p_client_id: clientId(),
      p_device: device,
      p_browser: browser,
      p_os: os,
      p_user_agent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
      p_login: login,
    })
    .then(() => {}, () => {});
}

// ---------------- Latido de sesión
// Un solo latido cada 5 minutos para toda la persona (no uno por pestaña):
// registra el equipo (como máximo cada 10 min) y confirma que la sesión siga
// abierta, en una sola llamada (my_heartbeat). Solo se ejecuta con la pestaña
// visible y una sola pestaña lo hace: navigator.locks y, de respaldo, una marca
// compartida en localStorage. Si la sesión fue cerrada, avisa a las demás pestañas.
const HB_KEY = 'xiris.heartbeat_at';
export const HEARTBEAT_MS = 5 * 60 * 1000;
let sessionBc = null;
function bc() {
  try {
    if (!sessionBc && typeof BroadcastChannel !== 'undefined') sessionBc = new BroadcastChannel('xiris-session');
  } catch {}
  return sessionBc;
}

// cb() se llama cuando cualquier pestaña detecta que la sesión fue cerrada
export function onSessionDead(cb) {
  const ch = bc();
  if (!ch) return () => {};
  const h = (e) => e.data?.dead && cb();
  ch.addEventListener('message', h);
  return () => ch.removeEventListener('message', h);
}

async function beat() {
  try {
    const last = Number(localStorage.getItem(HB_KEY) || 0);
    if (Date.now() - last < HEARTBEAT_MS - 15000) return null; // otra pestaña ya lo hizo
    localStorage.setItem(HB_KEY, String(Date.now()));
  } catch {}
  let log = true;
  try {
    log = Date.now() - Number(localStorage.getItem(LAST_KEY) || 0) >= 10 * 60 * 1000;
    if (log) localStorage.setItem(LAST_KEY, String(Date.now()));
  } catch {}
  const { device, browser, os } = describeUA();
  const { data, error } = await supabase.rpc('my_heartbeat', {
    p_client_id: clientId(),
    p_device: device,
    p_browser: browser,
    p_os: os,
    p_user_agent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
    p_log: log,
  });
  if (error) {
    // Migración sin aplicar: se usan las dos llamadas de antes
    if (error.code === 'PGRST202') {
      if (log) await logAccess({ login: false });
      return sessionAlive();
    }
    return true; // ante errores de red no se saca al usuario
  }
  const alive = data !== false;
  if (!alive) bc()?.postMessage({ dead: true });
  return alive;
}

// Devuelve true/false (sesión viva) o null si no tocaba latir (pestaña oculta u otra pestaña lo hizo)
export async function heartbeat() {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return null;
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return navigator.locks.request('xiris-heartbeat', { ifAvailable: true }, (lock) => (lock ? beat() : null));
  }
  return beat();
}

export async function sessionAlive() {
  const { data, error } = await supabase.rpc('my_session_alive');
  if (error) return true; // ante errores de red no se saca al usuario
  return data !== false;
}

export const listMyAccess = (userId = null) =>
  supabase.rpc('access_log_list', { p_user: userId, p_limit: 50 }).then(({ data, error }) => {
    if (error) throw new Error(error.message);
    return data ?? [];
  });

export const listTeamAccess = () =>
  supabase.rpc('access_log_team').then(({ data, error }) => {
    if (error) throw new Error(error.message);
    return data ?? [];
  });

export const closeUserSessions = (userId) =>
  supabase.rpc('sessions_close_user', { p_user: userId }).then(({ data, error }) => {
    if (error) throw new Error(error.message);
    return data;
  });

// ---------------- Verificación en dos pasos (TOTP)
export async function mfaStatus() {
  try {
  const [{ data: factors }, { data: aal }] = await Promise.all([supabase.auth.mfa.listFactors(), supabase.auth.mfa.getAuthenticatorAssuranceLevel()]);
  const totp = (factors?.totp ?? []).filter((f) => f.status === 'verified');
  return { factors: totp, current: aal?.currentLevel, next: aal?.nextLevel };
  } catch {
    return { factors: [] };
  }
}

export async function mfaNeedsCode() {
  try {
    const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    return data?.nextLevel === 'aal2' && data?.currentLevel !== 'aal2';
  } catch {
    return false;
  }
}

export async function mfaVerifyLogin(code) {
  const { data: factors, error } = await supabase.auth.mfa.listFactors();
  if (error) throw new Error(error.message);
  const f = (factors?.totp ?? []).find((x) => x.status === 'verified');
  if (!f) throw new Error('No hay un método de verificación configurado.');
  const { error: e2 } = await supabase.auth.mfa.challengeAndVerify({ factorId: f.id, code: code.trim() });
  if (e2) throw new Error('El código no es válido o ya venció. Intenta con el siguiente.');
}