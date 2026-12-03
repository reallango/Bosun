/**
 * The only public path: /decide/<token>. One route handler for GET and POST, answering self-contained HTML with no
 * script or /_next asset, so Cloudflare Access only has to bypass exactly this prefix. It never sets a cookie and
 * never signs anyone in.
 */
import { NextRequest, NextResponse } from 'next/server';
import { clientIp } from '@/lib/auth/middleware';
import { logAudit } from '@/lib/audit/logger';
import { decideLimiter, handleDecideGet, handleDecidePost } from '@/lib/notifications/decide';
import { renderErrorPage } from '@/lib/notifications/decide-html';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};

type Ctx = { params: Promise<{ token: string }> };

function html(body: string, status: number): NextResponse {
  return new NextResponse(body, { status, headers: HEADERS });
}

function rateLimited(ip: string | null): boolean {
  return !!ip && !decideLimiter.consume(ip).allowed;
}

async function auditRateLimited(request: NextRequest, ip: string | null): Promise<void> {
  await logAudit({
    action: 'notifications.decide_invalid', category: 'notifications', status: 'failure', ipAddress: ip ?? undefined,
    details: JSON.stringify({ reason: 'rate-limit', userAgent: request.headers.get('user-agent')?.slice(0, 200) ?? null }).slice(0, 900),
  }).catch(() => undefined);
}

export async function GET(request: NextRequest, { params }: Ctx) {
  const { token } = await params;
  const ip = clientIp(request);
  if (rateLimited(ip)) {
    await auditRateLimited(request, ip);
    return html(renderErrorPage('Too many attempts. Try again later.'), 429);
  }
  const result = await handleDecideGet(token, { ip, userAgent: request.headers.get('user-agent') });
  return html(result.html, result.status);
}

export async function POST(request: NextRequest, { params }: Ctx) {
  const { token } = await params;
  const ip = clientIp(request);
  if (rateLimited(ip)) {
    await auditRateLimited(request, ip);
    return html(renderErrorPage('Too many attempts. Try again later.'), 429);
  }
  const body: Record<string, unknown> = {};
  const type = request.headers.get('content-type') || '';
  if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
    const form = await request.formData().catch(() => null);
    if (form) {
      body.confirm = form.get('confirm');
      body.code = form.get('code');
    }
  }
  const result = await handleDecidePost(
    token,
    { ip, userAgent: request.headers.get('user-agent'), origin: request.headers.get('origin') },
    body,
  );
  return html(result.html, result.status);
}
