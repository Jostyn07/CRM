/** @type {import('next').NextConfig} */

const isDev = process.env.NODE_ENV !== 'production';
const supabase = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://*.supabase.co';
const supabaseWs = supabase.replace(/^https/, 'wss');

// CSP en modo Report-Only: no bloquea nada, solo reporta violaciones en la
// consola del navegador. Revisarlas unos días y luego cambiar la cabecera a
// 'Content-Security-Policy' para pasar a bloqueo.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${supabase} https://*.r2.cloudflarestorage.com https://picsum.photos`,
  `media-src 'self' data: blob: ${supabase} https://*.r2.cloudflarestorage.com`,
  "font-src 'self' data:",
  `connect-src 'self' ${supabase} ${supabaseWs} https://*.r2.cloudflarestorage.com https://*.telnyx.com wss://*.telnyx.com`,
  "frame-src 'self' blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Permissions-Policy', value: 'camera=(), geolocation=(), microphone=(self "https://app.wazzup24.com")' },
  { key: 'Content-Security-Policy-Report-Only', value: csp },
];

const nextConfig = {
  reactStrictMode: true,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

module.exports = nextConfig;
