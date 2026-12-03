'use client';
// Ruta: app/settings/usuarios/page.js
// Usuarios de la organización: lista, creación con contraseña (Edge Function
// invite-user), estado, rol, sucursales, permisos individuales y
// enlace para restablecer contraseña. Todo lo valida la base de datos.

import { useCallback, useEffect, useMemo, useState } from 'react';
import RequirePermission from '../../../components/ui/requirePermission';
import Modal from '../../../components/ui/modal';
import Icon, { IconText } from '../../../components/ui/icon';
import { SettingsHeader, bodyRow, cell, errorText, headRow } from '../../../components/settings/settingsTabs';
import { setUserPortals } from '../../../lib/clients/api';
import { supabase } from '../../../lib/supabase/client';
import { useSession } from '../../../lib/auth/sessionContext';
import { trackEvent } from '../../../lib/activity/tracker';

const STATUS = {
  active: { label: 'Activo', color: '#22c55e' },
  invited: { label: 'Invitado', color: '#f59e0b' },
  inactive: { label: 'Inactivo', color: '#9ca3af' },
  suspended: { label: 'Suspendido', color: '#ef4444' },
};
const SCOPE_LABEL = { own: 'Propio', branch: 'Sucursal', organization: 'Organización' };

export default function UsersPage() {
  return (
    <RequirePermission perm="users.view">
      <Users />
    </RequirePermission>
  );
}

async function loadAll() {
  const [p, ub, ur, r, b, perms, up, mu, gr, pt, upt] = await Promise.all([
    supabase.from('profiles').select('id, full_name, email, phone, status, created_at').order('full_name'),
    supabase.from('user_branches').select('user_id, branch_id, is_primary'),
    supabase.from('user_roles').select('user_id, role_id'),
    supabase.from('roles').select('id, key, name, is_system').order('name'),
    supabase.from('branches').select('id, name, status').order('name'),
    supabase.from('permissions').select('key, module, description').order('key'),
    supabase.from('user_permissions').select('user_id, permission_key, effect, scope'),
    supabase.rpc('get_manageable_user_ids'),
    supabase.rpc('get_grantable_role_ids'),
    supabase.from('client_portals').select('portal_key, name, branch_id').order('name'),
    supabase.from('user_portals').select('user_id, portal_key'),
  ]);
  const err = [p, ub, ur, r, b, perms].find((x) => x.error)?.error;
  if (err) throw err;

  const byUser = (rows, key = 'user_id') => rows.reduce((acc, x) => ((acc[x[key]] ||= []).push(x), acc), {});
  const branchesOf = byUser(ub.data);
  const rolesOf = byUser(ur.data);
  const overridesOf = byUser(up.data ?? []);
  const portalsOf = byUser(upt.data ?? []);
  const manageable = new Set((mu.data ?? []).map((x) => (typeof x === 'string' ? x : Object.values(x)[0])));
  const grantable = new Set((gr.data ?? []).map((x) => (typeof x === 'string' ? x : Object.values(x)[0])));

  return {
    users: p.data.map((u) => ({
      ...u,
      name: u.full_name || u.email,
      branchIds: (branchesOf[u.id] ?? []).sort((a, b) => b.is_primary - a.is_primary).map((x) => x.branch_id),
      roleIds: (rolesOf[u.id] ?? []).map((x) => x.role_id),
      overrides: overridesOf[u.id] ?? [],
      portalKeys: (portalsOf[u.id] ?? []).map((x) => x.portal_key),
      canManage: manageable.has(u.id),
    })),
    roles: r.data,
    grantableRoles: r.data.filter((x) => grantable.has(x.id)),
    branches: b.data,
    permissions: perms.data,
    // Portales de Asesorías (si la fuente de clientes está conectada)
    portals: (pt.error ? [] : pt.data ?? []).map((x) => ({ ...x, branch_name: b.data.find((br) => br.id === x.branch_id)?.name ?? null })),
  };
}

function Users() {
  const { can, user: me, activeBranchId } = useSession();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [fRole, setFRole] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fBranch, setFBranch] = useState(activeBranchId || '');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [editing, setEditing] = useState(null);

  const reload = useCallback(async () => {
    try {
      setData(await loadAll());
      setError(null);
    } catch (e) {
      setError(await errorText(e));
    }
  }, []);

  useEffect(() => {
    reload();
  }, [reload]);

  const rows = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.users.filter(
      (u) =>
        (!q || `${u.full_name ?? ''} ${u.email ?? ''}`.toLowerCase().includes(q)) &&
        (!fRole || u.roleIds.includes(fRole)) &&
        (!fStatus || u.status === fStatus) &&
        (!fBranch || u.branchIds.includes(fBranch))
    );
  }, [data, search, fRole, fStatus, fBranch]);

  const stats = useMemo(() => {
    const u = data?.users ?? [];
    return [
      ['Usuarios', u.length],
      ['Activos', u.filter((x) => x.status === 'active').length],
      ['Invitados', u.filter((x) => x.status === 'invited').length],
      ['Inactivos o suspendidos', u.filter((x) => x.status === 'inactive' || x.status === 'suspended').length],
    ];
  }, [data]);

  const roleName = (id) => data?.roles.find((r) => r.id === id)?.name ?? '—';
  const branchName = (id) => data?.branches.find((b) => b.id === id)?.name ?? '—';

  return (
    <main style={{ padding: '1.5rem', maxWidth: 1200 }}>
      <SettingsHeader
        title="Usuarios"
        subtitle="Invita a tu equipo y define su rol, sus sucursales y sus permisos."
        action={
          can('users.manage') && (
            <button className="btn btn-primary" onClick={() => setInviteOpen(true)}>
              + Crear usuario
            </button>
          )
        }
      />
      {error && <p style={{ color: 'var(--color-danger)', marginBottom: '0.8rem' }}>{error}</p>}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, marginBottom: '1rem' }}>
        {stats.map(([label, n]) => (
          <div key={label} className="card" style={{ padding: '0.7rem 1rem' }}>
            <div style={{ fontSize: '1.3rem', fontWeight: 700 }}>{n}</div>
            <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>{label}</div>
          </div>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: '0.8rem' }}>
        <input className="input" style={{ flex: '1 1 240px' }} placeholder="Buscar por nombre o correo…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className="input" style={{ width: 200 }} value={fRole} onChange={(e) => setFRole(e.target.value)}>
          <option value="">Todos los roles</option>
          {data?.roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <select className="input" style={{ width: 170 }} value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
          <option value="">Todos los estados</option>
          {Object.entries(STATUS).map(([k, v]) => (
            <option key={k} value={k}>
              {v.label}
            </option>
          ))}
        </select>
        <select className="input" style={{ width: 180 }} value={fBranch} onChange={(e) => setFBranch(e.target.value)}>
          <option value="">Todas las sucursales</option>
          {data?.branches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.86rem' }}>
          <thead>
            <tr style={headRow}>
              <th style={cell}>Nombre</th>
              <th style={cell}>Rol</th>
              <th style={cell}>Sucursales</th>
              {data?.portals.length > 0 && <th style={cell}>Portales</th>}
              <th style={cell}>Permisos individuales</th>
              <th style={cell}>Estado</th>
              <th style={cell} />
            </tr>
          </thead>
          <tbody>
            {!data && (
              <tr>
                <td colSpan={7} style={{ ...cell, textAlign: 'center', padding: '1.5rem' }}>
                  Cargando…
                </td>
              </tr>
            )}
            {data && rows.length === 0 && (
              <tr>
                <td colSpan={7} style={{ ...cell, textAlign: 'center', padding: '1.5rem', color: 'var(--color-text-muted)' }}>
                  No hay usuarios que coincidan.
                </td>
              </tr>
            )}
            {rows.map((u) => (
              <tr key={u.id} style={bodyRow}>
                <td style={cell}>
                  <div style={{ fontWeight: 600 }}>
                    {u.name}
                    {u.id === me?.id && <span style={{ fontWeight: 400, color: 'var(--color-text-muted)' }}> (tú)</span>}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>{u.email}</div>
                </td>
                <td style={cell}>{u.roleIds.map(roleName).join(', ') || '—'}</td>
                <td style={cell}>{u.branchIds.map(branchName).join(', ') || '—'}</td>
                {data.portals.length > 0 && <td style={cell}>{u.portalKeys.map((k) => data.portals.find((p) => p.portal_key === k)?.name ?? k).join(', ') || '—'}</td>}
                <td style={cell}>{u.overrides.length ? `${u.overrides.length} excepción(es)` : '—'}</td>
                <td style={cell}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS[u.status]?.color }} />
                    {STATUS[u.status]?.label ?? u.status}
                  </span>
                </td>
                <td style={{ ...cell, textAlign: 'right' }}>
                  {can('users.manage') && u.id !== me?.id && u.canManage && (
                    <button className="btn btn-secondary" onClick={() => setEditing(u)}>
                      Editar
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal open={inviteOpen} onClose={() => setInviteOpen(false)} title="Crear usuario" width={520}>
        {data && (
          <InviteForm
            data={data}
            onDone={() => {
              setInviteOpen(false);
              reload();
            }}
          />
        )}
      </Modal>

      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing ? `Editar: ${editing.name}` : ''} width={760}>
        {editing && data && (
          <EditUser
            user={editing}
            data={data}
            onClose={() => setEditing(null)}
            onSaved={async () => {
              setEditing(null);
              await reload();
            }}
          />
        )}
      </Modal>
    </main>
  );
}

// ------------------------------------------------------------------
function BranchChecklist({ branches, value, onChange, allowed }) {
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
      {branches
        .filter((b) => b.status === 'active')
        .map((b) => (
          <label key={b.id} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: '0.86rem', opacity: allowed(b.id) ? 1 : 0.5 }}>
            <input
              type="checkbox"
              disabled={!allowed(b.id)}
              checked={value.includes(b.id)}
              onChange={(e) => onChange(e.target.checked ? [...value, b.id] : value.filter((x) => x !== b.id))}
            />
            {b.name}
          </label>
        ))}
    </div>
  );
}

// Portales de Asesorías del usuario: separan los clientes entre sucursales.
// Con portales asignados, un admin de sucursal ve solo los clientes de esos
// portales; sin portales, ve los de los portales de sus sucursales.
function PortalChecklist({ portals, value, onChange }) {
  return (
    <div style={{ marginBottom: '1rem' }}>
      <span style={{ display: 'block', fontSize: '0.85rem', marginBottom: 6, fontWeight: 600 }}>Portales de Asesorías</span>
      {portals.length === 0 && (
        <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>Aún no hay portales: aparecen al sincronizar los clientes de Asesorías.</p>
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
        {portals.map((p) => (
          <label key={p.portal_key} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: '0.86rem' }}>
            <input
              type="checkbox"
              checked={value.includes(p.portal_key)}
              onChange={(e) => onChange(e.target.checked ? [...value, p.portal_key] : value.filter((x) => x !== p.portal_key))}
            />
            {p.name}
            {p.branch_name && <span style={{ fontSize: '0.74rem', color: 'var(--color-text-muted)' }}>({p.branch_name})</span>}
          </label>
        ))}
      </div>
      <p style={{ fontSize: '0.76rem', color: 'var(--color-text-muted)', marginTop: 4 }}>
        Solo administradores de sucursal y supervisores ven clientes por portal. Sin portales marcados, ven los de los portales de sus sucursales.
      </p>
    </div>
  );
}

function useBranchAllowed() {
  const { scopeOf, branches: mine } = useSession();
  const orgScope = scopeOf('users.manage') === 'organization';
  return (id) => orgScope || mine.some((b) => b.id === id);
}

// Contraseña: mínimo 8, letras y números (lo mismo valida el servidor)
function passwordProblem(p) {
  if (p.length < 8) return 'La contraseña debe tener al menos 8 caracteres.';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return 'La contraseña debe tener letras y números.';
  return null;
}

// Genera una contraseña fácil de dictar (sin 0/O, 1/l/I)
function generatePassword() {
  const letters = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const rnd = (set) => set[crypto.getRandomValues(new Uint32Array(1))[0] % set.length];
  let out = '';
  for (let i = 0; i < 7; i++) out += rnd(letters);
  for (let i = 0; i < 3; i++) out += rnd(digits);
  return out;
}

function PasswordField({ value, onChange, autoFocus }) {
  const [show, setShow] = useState(false);
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          className="input"
          type={show ? 'text' : 'password'}
          autoComplete="new-password"
          autoFocus={autoFocus}
          required
          minLength={8}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Mínimo 8 caracteres, letras y números"
          style={{ flex: 1 }}
        />
        <button type="button" className="btn btn-secondary" onClick={() => setShow((v) => !v)} title={show ? 'Ocultar' : 'Mostrar'}>
          <Icon name={show ? 'eye-off' : 'eye'} size={16} />
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            onChange(generatePassword());
            setShow(true);
          }}
        >
          Generar
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={!value}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            } catch {}
          }}
        >
          {copied ? <IconText name="check" size={14}>Copiado</IconText> : <IconText name="copy" size={14}>Copiar</IconText>}
        </button>
      </div>
    </div>
  );
}

function InviteForm({ data, onDone }) {
  const allowed = useBranchAllowed();
  const [v, setV] = useState({ full_name: '', email: '', role_key: 'operator', branch_ids: [], password: '' });
  const [portalKeys, setPortalKeys] = useState([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  async function submit(e) {
    e.preventDefault();
    setError(null);
    if (!v.branch_ids.length) return setError('Selecciona al menos una sucursal.');
    const pw = passwordProblem(v.password);
    if (pw) return setError(pw);
    setSaving(true);
    const { data: created, error: fnErr } = await supabase.functions.invoke('invite-user', { body: v });
    if (fnErr) {
      setSaving(false);
      return setError(await errorText(fnErr, 'No se pudo crear el usuario.'));
    }
    if (portalKeys.length && created?.user_id) {
      try {
        await setUserPortals(created.user_id, portalKeys);
      } catch (e) {
        window.alert(`El usuario se creó, pero no se pudieron asignar los portales: ${e.message}`);
      }
    }
    setSaving(false);
    trackEvent('user.created', { metadata: { role_key: v.role_key, branches: v.branch_ids.length } });
    window.alert(`Usuario creado.\n\nCorreo: ${v.email}\nContraseña: ${v.password}\n\nEntrégale estos datos por un medio seguro.`);
    onDone();
  }

  return (
    <form onSubmit={submit}>
      <label style={{ display: 'block', marginBottom: '0.7rem' }}>
        <span style={{ fontSize: '0.85rem' }}>Nombre completo</span>
        <input className="input" required value={v.full_name} onChange={(e) => setV({ ...v, full_name: e.target.value })} />
      </label>
      <label style={{ display: 'block', marginBottom: '0.7rem' }}>
        <span style={{ fontSize: '0.85rem' }}>Correo</span>
        <input className="input" type="email" required value={v.email} onChange={(e) => setV({ ...v, email: e.target.value })} />
      </label>
      <label style={{ display: 'block', marginBottom: '0.7rem' }}>
        <span style={{ fontSize: '0.85rem' }}>Rol</span>
        <select className="input" value={v.role_key} onChange={(e) => setV({ ...v, role_key: e.target.value })}>
          {data.grantableRoles.map((r) => (
            <option key={r.id} value={r.key}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <div style={{ marginBottom: '0.9rem' }}>
        <span style={{ display: 'block', fontSize: '0.85rem', marginBottom: 6 }}>Sucursales</span>
        <BranchChecklist branches={data.branches} value={v.branch_ids} onChange={(ids) => setV({ ...v, branch_ids: ids })} allowed={allowed} />
      </div>
      <PortalChecklist portals={data.portals} value={portalKeys} onChange={setPortalKeys} />
      <label style={{ display: 'block', marginBottom: '0.7rem' }}>
        <span style={{ fontSize: '0.85rem' }}>Contraseña</span>
        <PasswordField value={v.password} onChange={(password) => setV({ ...v, password })} />
      </label>
      <p style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)', marginBottom: '0.8rem' }}>
        El usuario queda activo de inmediato con esta contraseña; no se envía ningún correo. Entrégale sus datos por un medio seguro. Solo puedes asignar roles con igual o menor alcance que el tuyo.
      </p>
      {error && <p style={{ color: 'var(--color-danger)', fontSize: '0.85rem', marginBottom: '0.7rem' }}>{error}</p>}
      <button className="btn btn-primary" disabled={saving} style={{ width: '100%' }}>
        {saving ? 'Creando…' : 'Crear usuario'}
      </button>
    </form>
  );
}

// ------------------------------------------------------------------
function EditUser({ user, data, onClose, onSaved }) {
  const allowed = useBranchAllowed();
  const [status, setStatus] = useState(user.status);
  const [roleId, setRoleId] = useState(user.roleIds[0] ?? '');
  const [branchIds, setBranchIds] = useState(user.branchIds);
  const [portalKeys, setPortalKeys] = useState(user.portalKeys);
  const [overrides, setOverrides] = useState(() => Object.fromEntries(user.overrides.map((o) => [o.permission_key, o])));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [info, setInfo] = useState(null);

  const modules = useMemo(() => {
    const m = {};
    for (const p of data.permissions) (m[p.module] ||= []).push(p);
    return m;
  }, [data.permissions]);

  function setOverride(key, value) {
    setOverrides((o) => {
      const next = { ...o };
      if (value === '') delete next[key];
      else if (value === 'deny') next[key] = { permission_key: key, effect: 'deny', scope: null };
      else next[key] = { permission_key: key, effect: 'allow', scope: value };
      return next;
    });
  }

  async function save() {
    setError(null);
    if (!branchIds.length) return setError('El usuario debe tener al menos una sucursal.');
    setSaving(true);
    try {
      // Estado
      if (status !== user.status) {
        const { error: e } = await supabase.from('profiles').update({ status }).eq('id', user.id);
        if (e) throw e;
      }
      // Rol (uno por usuario en esta pantalla)
      if (roleId && !(user.roleIds.length === 1 && user.roleIds[0] === roleId)) {
        const { error: e1 } = await supabase.from('user_roles').insert({ user_id: user.id, role_id: roleId });
        if (e1 && e1.code !== '23505') throw e1;
        const old = user.roleIds.filter((r) => r !== roleId);
        if (old.length) {
          const { error: e2 } = await supabase.from('user_roles').delete().eq('user_id', user.id).in('role_id', old);
          if (e2) throw e2;
        }
      }
      // Sucursales
      const add = branchIds.filter((b) => !user.branchIds.includes(b));
      const remove = user.branchIds.filter((b) => !branchIds.includes(b));
      if (add.length) {
        const { error: e } = await supabase.from('user_branches').insert(add.map((branch_id) => ({ user_id: user.id, branch_id })));
        if (e) throw e;
      }
      if (remove.length) {
        const { error: e } = await supabase.from('user_branches').delete().eq('user_id', user.id).in('branch_id', remove);
        if (e) throw e;
      }
      // Portales de Asesorías
      const samePortals = portalKeys.length === user.portalKeys.length && portalKeys.every((k) => user.portalKeys.includes(k));
      if (!samePortals) await setUserPortals(user.id, portalKeys);
      // Permisos individuales
      const before = Object.fromEntries(user.overrides.map((o) => [o.permission_key, o]));
      const changedKeys = new Set([...Object.keys(before), ...Object.keys(overrides)]);
      for (const key of changedKeys) {
        const a = before[key];
        const b = overrides[key];
        if (a && b && a.effect === b.effect && a.scope === b.scope) continue;
        if (a) {
          const { error: e } = await supabase.from('user_permissions').delete().eq('user_id', user.id).eq('permission_key', key);
          if (e) throw e;
        }
        if (b) {
          const { error: e } = await supabase.from('user_permissions').insert({ user_id: user.id, permission_key: key, effect: b.effect, scope: b.scope });
          if (e) throw e;
        }
      }
      trackEvent('user.edited', { entityType: 'profiles', entityId: user.id });
      onSaved();
    } catch (e) {
      setError(await errorText(e));
    } finally {
      setSaving(false);
    }
  }

  const [pwOpen, setPwOpen] = useState(false);
  const [newPw, setNewPw] = useState('');
  async function setPassword() {
    setError(null);
    setInfo(null);
    const pw = passwordProblem(newPw);
    if (pw) return setError(pw);
    setSaving(true);
    const { error: fnErr } = await supabase.functions.invoke('invite-user', { body: { action: 'set_password', user_id: user.id, password: newPw } });
    setSaving(false);
    if (fnErr) return setError(await errorText(fnErr, 'No se pudo cambiar la contraseña.'));
    trackEvent('user.password_set', { entityType: 'profiles', entityId: user.id });
    setInfo(`Contraseña actualizada para ${user.email}. Entrégasela por un medio seguro.`);
    setPwOpen(false);
    setNewPw('');
  }

  const label = { display: 'block', fontSize: '0.85rem', marginBottom: 6, fontWeight: 600 };

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: '1rem' }}>
        <label>
          <span style={label}>Estado</span>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="active">Activo</option>
            <option value="inactive">Inactivo</option>
            <option value="suspended">Suspendido</option>
            {user.status === 'invited' && <option value="invited">Invitado</option>}
          </select>
        </label>
        <label>
          <span style={label}>Rol</span>
          <select className="input" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
            {data.grantableRoles.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div style={{ marginBottom: '1rem' }}>
        <span style={label}>Sucursales</span>
        <BranchChecklist branches={data.branches} value={branchIds} onChange={setBranchIds} allowed={allowed} />
      </div>
      <PortalChecklist portals={data.portals} value={portalKeys} onChange={setPortalKeys} />

      <span style={label}>Permisos individuales</span>
      <p style={{ fontSize: '0.78rem', color: 'var(--color-text-muted)', marginBottom: 8 }}>
        &ldquo;Según su rol&rdquo; usa lo que da el rol. Puedes conceder un permiso extra (por ejemplo, Importar) o denegarlo aunque el rol lo tenga.
      </p>
      <div className="card" style={{ padding: 0, maxHeight: 300, overflowY: 'auto', marginBottom: '1rem' }}>
        {Object.entries(modules).map(([mod, perms]) => (
          <div key={mod}>
            <div style={{ padding: '0.4rem 0.75rem', fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', background: 'var(--color-btn-secondary-bg)' }}>{mod}</div>
            {perms.map((p) => {
              const o = overrides[p.key];
              const value = !o ? '' : o.effect === 'deny' ? 'deny' : o.scope;
              return (
                <div key={p.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '0.35rem 0.75rem', borderBottom: '1px solid var(--color-border)', fontSize: '0.84rem' }}>
                  <span>{p.description}</span>
                  <select className="input" style={{ width: 200, height: 32 }} value={value} onChange={(e) => setOverride(p.key, e.target.value)}>
                    <option value="">Según su rol</option>
                    <option value="own">Permitir · {SCOPE_LABEL.own}</option>
                    <option value="branch">Permitir · {SCOPE_LABEL.branch}</option>
                    <option value="organization">Permitir · {SCOPE_LABEL.organization}</option>
                    <option value="deny">Denegar</option>
                  </select>
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {info && <p style={{ fontSize: '0.84rem', marginBottom: '0.7rem' }}>{info}</p>}
      {error && <p style={{ color: 'var(--color-danger)', fontSize: '0.85rem', marginBottom: '0.7rem' }}>{error}</p>}

      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        {pwOpen ? (
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', flex: '1 1 100%' }}>
            <div style={{ flex: '1 1 320px' }}>
              <PasswordField value={newPw} onChange={setNewPw} autoFocus />
            </div>
            <button className="btn btn-primary" onClick={setPassword} disabled={saving || !newPw}>
              Guardar contraseña
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => {
                setPwOpen(false);
                setNewPw('');
              }}
            >
              Cancelar
            </button>
          </div>
        ) : (
          <button className="btn btn-secondary" onClick={() => setPwOpen(true)} disabled={saving}>
            <IconText name="key-round" size={15}>Cambiar contraseña</IconText>
          </button>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-secondary" onClick={onClose} disabled={saving}>
            Cancelar
          </button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>
            {saving ? 'Guardando…' : 'Guardar'}
          </button>
        </div>
      </div>
    </div>
  );
}