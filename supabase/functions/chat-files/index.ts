// Ruta: supabase/functions/chat-files/index.ts
// Archivos de la comunicación interna, WhatsApp y tickets en Cloudflare R2.
//
// Esta función NO mueve archivos: solo revisa permisos y entrega enlaces
// temporales firmados. El navegador sube y descarga directo de R2, así los
// archivos pesados no pasan por Supabase.
//
// POST (con la sesión del usuario):
//   { action: "upload", conversation_id, name, mime, size }
//       → { path: "r2:<org>/<chat>/<uuid>-<nombre>", url }   (PUT, 15 min)
//   { action: "sign", paths: ["r2:...", ...], download?: { "<path>": "nombre.ext" } }
//       → { urls: { "<path>": "https://..." } }              (GET, 1 h)
//   { action: "copy", from: "r2:...", conversation_id, name }
//       → { path }   copia dentro de R2 (reenviar)
//   { action: "delete", paths?: ["r2:...", ...] }
//       → { deleted: n, pending: n }
//     Borra de R2 SOLO las rutas que la persona dejó en chat_deleted_files
//     (las registra chat_delete_group). Sin "paths" procesa hasta 500 rutas
//     pendientes de esa persona: sirve para limpiar huérfanos.
//
// Permisos: la misma regla de siempre (public.chat_file_access): miembros del
// chat, o quien puede auditarlo.
//
// WhatsApp: con scope: "wa" la misma función sirve los archivos de WhatsApp.
// Permisos con public.wa_file_access; en R2 viven bajo la carpeta "wa/".
//
// Secretos (Edge Functions → Secrets): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID,
// R2_SECRET_ACCESS_KEY, R2_BUCKET (crm). Más SUPABASE_URL, SUPABASE_ANON_KEY,
// SUPABASE_SERVICE_ROLE_KEY y APP_URL / ALLOWED_ORIGINS para CORS.
// Nunca van en el front. El bucket de R2 necesita una regla CORS (PUT/GET/HEAD)
// para el dominio de la app.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { AwsClient } from "npm:aws4fetch@1.0.20";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const ACCOUNT = Deno.env.get("R2_ACCOUNT_ID") ?? "";
const BUCKET = Deno.env.get("R2_BUCKET") ?? "crm";
const r2 = new AwsClient({
  accessKeyId: Deno.env.get("R2_ACCESS_KEY_ID") ?? "",
  secretAccessKey: Deno.env.get("R2_SECRET_ACCESS_KEY") ?? "",
  service: "s3",
  region: "auto",
});
const R2_BASE = `https://${ACCOUNT}.r2.cloudflarestorage.com/${BUCKET}`;

const MAX_BYTES = 50 * 1024 * 1024;

function normOrigin(o: string) {
  return o.trim().replace(/\/+$/, "").toLowerCase();
}
const ALLOWED = [Deno.env.get("APP_URL") ?? "", ...(Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",")]
  .map(normOrigin)
  .filter(Boolean);

function corsFor(req: Request) {
  const origin = normOrigin(req.headers.get("Origin") ?? "");
  const ok = !ALLOWED.length || ALLOWED.includes(origin) || origin.startsWith("http://localhost");
  return {
    "Access-Control-Allow-Origin": ok && origin ? req.headers.get("Origin")! : ALLOWED[0] ?? "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

function safeName(name: string) {
  return (name || "archivo")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-+/g, "-")
    .replace(/^[.-]+/, "")
    .slice(-120);
}

const keyOf = (path: string) => path.replace(/^r2:/, "");
const encodeKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");

async function presign(method: "GET" | "PUT" | "DELETE", key: string, expires: number, extra: Record<string, string> = {}) {
  const url = new URL(`${R2_BASE}/${encodeKey(key)}`);
  url.searchParams.set("X-Amz-Expires", String(expires));
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  const signed = await r2.sign(new Request(url, { method }), { aws: { signQuery: true } });
  return signed.url;
}

// Borra un objeto de R2 (404 = ya no existe = éxito)
async function deleteObject(key: string): Promise<boolean> {
  try {
    const res = await r2.fetch(`${R2_BASE}/${encodeKey(key)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      console.error("delete", res.status, (await res.text()).slice(0, 300));
      return false;
    }
    await res.body?.cancel();
    return true;
  } catch (e) {
    console.error("delete", e);
    return false;
  }
}

Deno.serve(async (req) => {
  const cors = corsFor(req);
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
  if (!ACCOUNT) return json({ error: "Falta configurar R2 (R2_ACCOUNT_ID)" }, 500);

  // Siempre con la sesión de la persona: los permisos los decide la base
  const user = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: u } = await user.auth.getUser();
  if (!u?.user) return json({ error: "Sesión no válida" }, 401);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Solicitud no válida" }, 400);
  }

  const wa = body.scope === "wa";
  // Ruta guardada "r2:<org>/<chat>/..." → llave en R2 (WhatsApp va en "wa/")
  const r2Key = (rel: string) => (wa ? `wa/${rel}` : rel);
  const canAccess = async (rel: string, write: boolean) => {
    const { data } = await user.rpc(wa ? "wa_file_access" : "chat_file_access", { p_name: rel, p_write: write });
    return data === true;
  };

  // ---------------------------------------------------------------- Subir
  if (body.action === "upload") {
    const conv = String(body.conversation_id ?? "");
    const size = Number(body.size ?? 0);
    if (!conv) return json({ error: "Falta el chat" }, 400);
    if (!size) return json({ error: "El archivo está vacío o no se pudo leer" }, 400);
    if (size > MAX_BYTES) return json({ error: "El archivo supera el límite de 50 MB." }, 413);
    const { data: org } = await user.rpc("my_org_id");
    if (!org) return json({ error: "Sesión no válida" }, 401);
    const key = `${org}/${conv}/${crypto.randomUUID()}-${safeName(String(body.name ?? ""))}`;
    if (!(await canAccess(key, true))) return json({ error: "No perteneces a este chat" }, 403);
    const url = await presign("PUT", r2Key(key), 15 * 60);
    return json({ path: `r2:${key}`, url });
  }

  // ---------------------------------------------------------------- Copiar (reenviar)
  // { action: "copy", from: "r2:...", conversation_id, name } → { path }
  // Copia dentro de R2 sin descargar el archivo
  if (body.action === "copy") {
    const from = String(body.from ?? "");
    const conv = String(body.conversation_id ?? "");
    if (!from.startsWith("r2:") || !conv) return json({ error: "Solicitud no válida" }, 400);
    const src = keyOf(from);
    if (!(await canAccess(src, false))) return json({ error: "No tienes acceso a este archivo" }, 403);
    const { data: org } = await user.rpc("my_org_id");
    if (!org) return json({ error: "Sesión no válida" }, 401);
    const key = `${org}/${conv}/${crypto.randomUUID()}-${safeName(String(body.name ?? src.split("/").pop() ?? ""))}`;
    if (!(await canAccess(key, true))) return json({ error: "No perteneces a este chat" }, 403);
    const res = await r2.fetch(`${R2_BASE}/${encodeKey(r2Key(key))}`, {
      method: "PUT",
      headers: { "x-amz-copy-source": `/${BUCKET}/${encodeKey(r2Key(src))}` },
    });
    if (!res.ok) {
      console.error("copy", res.status, (await res.text()).slice(0, 300));
      return json({ error: "No se pudo copiar el archivo" }, 502);
    }
    return json({ path: `r2:${key}` });
  }

  // ---------------------------------------------------------------- Ver / descargar
  if (body.action === "sign") {
    const paths: string[] = Array.isArray(body.paths) ? body.paths.filter((p: unknown) => typeof p === "string" && p.startsWith("r2:")).slice(0, 200) : [];
    const names: Record<string, string> = body.download && typeof body.download === "object" ? body.download : {};
    const urls: Record<string, string> = {};
    await Promise.all(
      [...new Set(paths)].map(async (p) => {
        const key = keyOf(p);
        if (!(await canAccess(key, false))) return;
        const extra: Record<string, string> = {};
        if (names[p]) extra["response-content-disposition"] = `attachment; filename="${safeName(names[p])}"`;
        urls[p] = await presign("GET", r2Key(key), 3600, extra);
      }),
    );
    return json({ urls });
  }

  // ---------------------------------------------------------------- Borrar (grupos eliminados / huérfanos)
  // Solo se borra lo que chat_delete_group dejó en chat_deleted_files a nombre
  // de esta persona; nadie puede borrar archivos arbitrarios.
  if (body.action === "delete" && !wa) {
    const asked: string[] = Array.isArray(body.paths) ? body.paths.filter((p: unknown) => typeof p === "string" && p.startsWith("r2:")).slice(0, 500) : [];
    let q = admin.from("chat_deleted_files").select("path").eq("deleted_by", u.user.id).like("path", "r2:%").limit(500);
    if (asked.length) q = q.in("path", asked);
    const { data: rows } = await q;
    let deleted = 0;
    const list = rows ?? [];
    // De 10 en 10 para no saturar R2 ni el tiempo de la función
    for (let i = 0; i < list.length; i += 10) {
      await Promise.all(
        list.slice(i, i + 10).map(async (r) => {
          if (await deleteObject(keyOf(r.path))) {
            deleted++;
            await admin.from("chat_deleted_files").delete().eq("path", r.path);
          }
        }),
      );
    }
    const { count } = await admin
      .from("chat_deleted_files")
      .select("path", { count: "exact", head: true })
      .eq("deleted_by", u.user.id)
      .like("path", "r2:%");
    return json({ deleted, pending: count ?? 0 });
  }

  return json({ error: "Acción no válida" }, 400);
});
