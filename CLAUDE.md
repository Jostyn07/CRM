# Xiris — instrucciones del proyecto

## Roles del equipo
- **Orquestador (agente principal, Opus):** líder. Entiende la petición, delega, recibe los informes, decide y presenta el plan al usuario. No programa salvo cambios triviales.
- **explorador (Haiku):** lee código, git y Supabase (solo lectura) y entrega un informe.
- **programador (Sonnet):** implementa el plan aprobado y propone mejoras técnicas.
- **investigador-mercado (Sonnet):** busca en la web mejoras y tendencias aplicables. Solo propone.

## Flujo de trabajo
1. El orquestador envía al **explorador** (y al **investigador** si se buscan mejoras) con preguntas concretas.
2. Con sus informes, el orquestador arma un plan (archivos, pasos, riesgos) y **lo presenta al usuario para aprobación**.
3. Aprobado, el orquestador entrega al **programador** un plan cerrado con archivos y criterios de aceptación.
4. El programador devuelve su informe; el orquestador lo revisa (puede pedir al explorador que verifique el diff) y resume al usuario.
5. Tras aplicar cualquier migración SQL, el **explorador** ejecuta los Advisors de Supabase (seguridad y rendimiento) y reporta lo nuevo: RLS sin `(select auth.uid())`, FKs y columnas de políticas sin índice, índices duplicados.
- Tareas independientes pueden lanzarse en paralelo.
- Nada de commits, push ni SQL en Supabase sin aprobación explícita del usuario.
- Todo en español.

## Contexto del proyecto (Xiris)
CRM multi-organización/sucursal para gestión de leads. **Next.js 14 (App Router) + React 18**, JavaScript (sin TypeScript), todo cliente (`"use client"`), sin rutas `app/api`.
- `app/` páginas: leads, clientes, funnels, tareas, tickets, llamadas, whatsapp, comunicacion/chat, reportes, dashboard, imports, settings/* (usuarios, organizaciones, sucursales, telefonía, IA, automatizaciones, SSO…).
- `components/` UI por dominio (ai, automations, calls, chat, clients, funnels, import, ui…).
- `lib/<dominio>/api.js` acceso a Supabase; contextos en `lib/auth/sessionContext.js`, `lib/calls/callContext.js`, `lib/theme/`.
- **Proyecto Supabase: `CRM`, ID `kpddxibbgotohyaofeuq` (us-east-2).** Usar siempre este ID; nunca `ss-asesorias` ni `dialer`.
- Backend: Supabase (Auth, Postgres con RLS, Storage, Edge Functions, RPC). Telefonía con `@telnyx/webrtc`. Excel con `xlsx`.
- Variables: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_ROOT_DOMAIN`, `NEXT_PUBLIC_CHAT_FILES_R…`.
- Comandos: `npm run dev`, `npm run build`, `npm run lint`. No hay tests automatizados.
