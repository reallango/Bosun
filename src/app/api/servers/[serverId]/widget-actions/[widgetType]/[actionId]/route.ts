import { NextRequest, NextResponse } from 'next/server';
import { clientIp, requireAuth } from '@/lib/auth/middleware';
import { requirePermission } from '@/lib/permissions/authorize';
import { resolveActionAccess } from '@/lib/widgets/runtime/own-mode';
import { consumeActionRateLimit } from '@/lib/utils/rate-limiter';
import { fail, failFrom } from '@/lib/api/response';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { isBootAction } from '@/lib/widgets/runtime/boot-access';
import { loadWidgetSpec, RuntimeError } from '@/lib/widgets/runtime/execute';
import { openTerminalAction } from '@/lib/widgets/runtime/terminal-action';
import { resolveTarget, TargetError } from '@/lib/widgets/runtime/resource-check';
import { runWidgetAction, type ActionBody } from '@/lib/widgets/runtime/run-action';
import { widgetTypeApiProblem } from '@/lib/widgets/package-api-level';
/**
 * Run one action of a package widget: POST /api/servers/:serverId/widget-actions/:widgetType/:actionId
 * with { params: {...}, confirm: true }. This is the same call the widget's buttons make, so an API
 * key can do exactly what the widget does, no more: the action's own permission (declared by the
 * package and granted through permission groups) is required, parameters are validated against the
 * action's declaration, and `confirm: true` is required for actions that ask for confirmation.
 * See /api/openapi.json for every action with its parameters.
 */
export async function POST(
  request: NextRequest,
  props: { params: Promise<{ serverId: string; widgetType: string; actionId: string }> }
) {
  const params = await props.params;
  const auth = await requireAuth(request);
  if (auth instanceof NextResponse) return auth;
  const { serverId, widgetType, actionId } = params;

  try {
    const loaded = await loadWidgetSpec(widgetType);
    if (!loaded) {
      const newer = await widgetTypeApiProblem(widgetType);
      return newer ? fail(newer, 422, 'NEWER_BOSUN_REQUIRED') : fail('Unknown widget action', 404, 'NOT_FOUND');
    }
    const action = loaded.spec.actions.find(a => a.id === actionId);
    if (!action) return fail('Unknown widget action', 404, 'NOT_FOUND');
    const auditBootDenied = async (error: string) => {
      if (!isBootAction(widgetType, actionId)) return;
      // The permission check runs before the body is parsed; read a small body only to record the path.
      let path: string | undefined;
      if (Number(request.headers.get('content-length') ?? 0) <= 16_384) {
        try {
          const body = await request.clone().json() as { params?: { path?: unknown } };
          if (typeof body?.params?.path === 'string') path = body.params.path;
        } catch { /* no body, or not JSON: the audit still records the action */ }
      }
      void logAudit({
        userId: auth.userId, serverId, action: AuditActions.WIDGET_ACTION, status: 'failure',
        details: JSON.stringify({ widget: widgetType, action: actionId, ...(path ? { path } : {}), error }).slice(0, 900),
        ipAddress: clientIp(request) ?? undefined,
      });
    };
    // An action that names its stack or container (action.target) is checked against that exact one once the request
    // has been read, so a grant limited to some stacks or containers works; any other action needs the permission for
    // the whole server. A caller that does not hold the action's permission but does hold the action's `own` permission
    // runs it in own mode (the runtime sets BOSUN_OWN_PRINCIPAL; the package's scripts restrict it to the caller's own
    // objects). Privileged variants and prune actions declare no `own`, so they stay behind their own permissions.
    const access = async (resource?: import('@/lib/permissions/evaluate').ResourceContext) =>
      resolveActionAccess(action, (permission, target) => requirePermission(auth, permission, serverId, target), resource);
    let ownMode = false;
    if (!action.target) {
      const allowed = await access();
      if (!allowed.ok) {
        await auditBootDenied(allowed.unavailable ?? `requires ${action.permission}`);
        return allowed.unavailable ? fail(allowed.unavailable, 403, 'FORBIDDEN') : allowed.denied as NextResponse;
      }
      ownMode = allowed.ownMode;
    }

    let body: ActionBody;
    try { body = await request.json(); } catch { body = {}; }
    if (action.target) {
      const params = body.params && typeof body.params === 'object' ? body.params as Record<string, unknown> : undefined;
      const value = action.kind === 'terminal' ? body.ref : params?.[action.target.param];
      const kindValue = 'byKind' in action.target ? (params?.[action.target.byKind] ?? action.params[action.target.byKind]?.default) : undefined;
      let resource;
      try { resource = await resolveTarget(serverId, loaded, action.target, value, kindValue); } catch (e) {
        if (e instanceof TargetError) return fail(e.message, e.status, e.code);
        throw e;
      }
      const permitted = await access(resource);
      if (!permitted.ok) {
        await auditBootDenied(permitted.unavailable ?? `requires ${action.permission}`);
        return permitted.unavailable ? fail(permitted.unavailable, 403, 'FORBIDDEN') : permitted.denied as NextResponse;
      }
      ownMode = permitted.ownMode;
    }
    // A terminal action runs one command the package declared in an interactive terminal: API keys get a token for an
    // API terminal (after the action's check), a signed-in Full access user a token for the web terminal. The target is
    // `ref`; see lib/widgets/runtime/terminal-action.ts.
    if (action.kind === 'screen') return fail('This action only opens a screen in the web UI', 400, 'NOT_RUNNABLE');
    if (action.kind === 'terminal') {
      return openTerminalAction(auth, serverId, loaded, action, typeof body.ref === 'string' ? body.ref.trim() : '');
    }
    if (action.confirm && body.confirm !== true) return fail('Confirmation required', 400, 'CONFIRM_REQUIRED');
    const limit = consumeActionRateLimit(auth.userId);
    if (!limit.allowed) return fail('Too many actions, slow down', 429, 'RATE_LIMITED');

    return await runWidgetAction(auth, serverId, loaded, action, body, { ip: clientIp(request) ?? undefined, ownMode, allowOverride: true });
  } catch (error) {
    if (error instanceof RuntimeError) return fail(error.message, error.status, error.code);
    return failFrom(error);
  }
}
