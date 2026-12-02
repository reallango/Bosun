/**
 * The generic display MCP tools. They work for any package that declares an action of kind `display`; the package's
 * permission is checked against the server and the package's script supplies the endpoint. A session id (returned by a
 * widget's console action) is the preferred way in; `server_id` + `vm_id` is accepted when no session exists yet.
 */
import type { TokenPayload } from '@/lib/auth/jwt';
import { hasPermission } from '@/lib/permissions/authorize';
import { logAudit } from '@/lib/audit/logger';
import type { CatalogTool, JsonSchema, ObjectJsonSchema, ToolResult } from '@/lib/mcp/types';
import { errorResult, textResult } from '@/lib/mcp/format';
import { getDisplaySession, sessionEndpoint, sessionUsable } from './session';
import { resolveDisplayProvider, runDisplayProvider } from './provider';
import { getDisplayManager, type DisplayDriver, type DriverRequest } from './manager';
import type { DisplayEndpoint } from './endpoint';
import { isSinglePrintableKey, keyAuditText } from './key-audit';
import { resolveSecretRef, type ResolvedSecret } from '@/lib/secrets/store';
import { isCtrlAltDelete } from './keysym';

export interface DisplayContext { auth: TokenPayload; ip?: string }

/** The calls the tools make to the rest of Bosun; injectable so the permission and audit rules are unit-testable. */
export interface DisplayDeps {
  getSession: typeof getDisplaySession;
  sessionUsable: typeof sessionUsable;
  hasPermission: typeof hasPermission;
  resolveProvider: typeof resolveDisplayProvider;
  runProvider: typeof runDisplayProvider;
  getDriver: (req: DriverRequest) => Promise<DisplayDriver>;
  audit: typeof logAudit;
  /** Resolve a `secret:<name>` handle for the display sink (never returns the value to the caller). */
  resolveSecret: (ref: string, options: { sink: 'display.type'; serverId: string; target: string; principal: TokenPayload; ip?: string }) => Promise<ResolvedSecret>;
}

const defaultDeps: DisplayDeps = {
  getSession: getDisplaySession,
  sessionUsable,
  hasPermission,
  resolveProvider: resolveDisplayProvider,
  runProvider: runDisplayProvider,
  getDriver: req => getDisplayManager().driver(req),
  audit: logAudit,
  resolveSecret: (ref, options) => resolveSecretRef(ref, options),
};

const SESSION_ID: JsonSchema = {
  type: 'string', minLength: 8, maxLength: 80,
  description: 'Display session id returned by a widget console action (the preferred way to address a display).',
};
const SERVER_ID: JsonSchema = {
  type: 'string', minLength: 1, maxLength: 128,
  description: 'Server id (call servers_list to find one). Required together with vm_id when no session_id is given.',
};
const VM_ID: JsonSchema = {
  type: 'string', minLength: 1, maxLength: 128,
  description: 'The target id the package displays (for the VM widget, the VM UUID/GUID). Required together with server_id when no session_id is given.',
};
const WIDGET_TYPE: JsonSchema = {
  type: 'string', minLength: 1, maxLength: 80,
  description: 'Only when several widgets offer a display: the widget type to use.',
};
const ACTION_ID: JsonSchema = {
  type: 'string', minLength: 1, maxLength: 80,
  description: 'Only when a widget has several display actions: the action id to use.',
};

function common(extra: Record<string, JsonSchema>): ObjectJsonSchema {
  return {
    type: 'object',
    properties: {
      session_id: SESSION_ID, server_id: SERVER_ID, vm_id: VM_ID,
      widget_type: WIDGET_TYPE, action_id: ACTION_ID, ...extra,
    },
    additionalProperties: false,
  };
}

const SCREENSHOT_FIRST = 'Take display_screenshot first to see the screen; take another screenshot after the action to confirm what changed.';

/** The six fixed tools, added to the core catalog. */
export function displayTools(): CatalogTool[] {
  const tools: CatalogTool[] = [
    {
      kind: 'core', coreName: 'display_screenshot', name: 'display_screenshot',
      title: 'Display: screenshot',
      description: `Return the current screen of a remote display as a PNG image, with its pixel size. ${SCREENSHOT_FIRST} Use max_width to downscale a large screen; click coordinates are then in the downscaled image and are scaled back for you.`,
      inputSchema: common({ max_width: { type: 'integer', minimum: 64, maximum: 4096, description: 'Downscale the image to this width (the height follows).' } }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      kind: 'core', coreName: 'display_click', name: 'display_click',
      title: 'Display: click',
      description: `Click at a pixel coordinate of the last screenshot. ${SCREENSHOT_FIRST}`,
      inputSchema: common({
        x: { type: 'integer', minimum: 0, maximum: 100000, description: 'X in the last screenshot image.' },
        y: { type: 'integer', minimum: 0, maximum: 100000, description: 'Y in the last screenshot image.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
        double: { type: 'boolean', description: 'Double-click.' },
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      kind: 'core', coreName: 'display_move', name: 'display_move',
      title: 'Display: move the pointer',
      description: `Move the mouse pointer to a pixel coordinate of the last screenshot (useful before hovering or dragging). ${SCREENSHOT_FIRST}`,
      inputSchema: common({
        x: { type: 'integer', minimum: 0, maximum: 100000, description: 'X in the last screenshot image.' },
        y: { type: 'integer', minimum: 0, maximum: 100000, description: 'Y in the last screenshot image.' },
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      kind: 'core', coreName: 'display_scroll', name: 'display_scroll',
      title: 'Display: scroll',
      description: `Scroll the wheel at a pixel coordinate of the last screenshot. ${SCREENSHOT_FIRST}`,
      inputSchema: common({
        x: { type: 'integer', minimum: 0, maximum: 100000, description: 'X in the last screenshot image.' },
        y: { type: 'integer', minimum: 0, maximum: 100000, description: 'Y in the last screenshot image.' },
        dy: { type: 'integer', minimum: -100, maximum: 100, description: 'Wheel steps: positive scrolls down, negative up.' },
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      kind: 'core', coreName: 'display_type', name: 'display_type',
      title: 'Display: type text',
      description: `Type text into the focused field of the remote display (newline presses Return; upper case and symbols use Shift automatically). Pass exactly one of text or secret; a secret handle keeps the value out of this conversation. ${SCREENSHOT_FIRST}`,
      inputSchema: common({
        text: { type: 'string', minLength: 1, maxLength: 4000, description: 'The text to type.' },
        secret: { type: 'string', minLength: 1, maxLength: 200, description: 'A secret handle (secret:<name>) or name created with secret_generate. The value is typed by the server and is never returned.' },
      }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      kind: 'core', coreName: 'display_key', name: 'display_key',
      title: 'Display: press keys',
      description: `Press a key combination such as "ctrl+alt+delete", "enter", "f2" or "capslock". ${SCREENSHOT_FIRST}`,
      inputSchema: common({ keys: { type: 'string', minLength: 1, maxLength: 200, description: 'The combination, e.g. ctrl+alt+delete.' } }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
  ];
  return tools;
}

interface Target { serverId: string; vmId: string; endpoint: DisplayEndpoint; permission: string }

function requiredInt(args: Record<string, unknown>, name: string, min: number, max: number): number {
  const n = Number(args[name]);
  if (!Number.isFinite(n)) throw new Error(`${name} is required`);
  const v = Math.round(n);
  if (v < min || v > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return v;
}

function requiredText(args: Record<string, unknown>, name: string, max: number): string {
  const v = args[name];
  if (typeof v !== 'string' || !v.length) throw new Error(`${name} is required`);
  if (v.length > max) throw new Error(`${name} may be at most ${max} characters`);
  return v;
}

function optionalText(args: Record<string, unknown>, name: string, max: number): string | null {
  const v = args[name];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new Error(`${name} must be text`);
  if (v.length > max) throw new Error(`${name} may be at most ${max} characters`);
  return v;
}

/** Find the display the call addresses, checking the package permission that governs it. */
async function resolveTarget(ctx: DisplayContext, args: Record<string, unknown>, deps: DisplayDeps): Promise<Target> {
  const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
  if (sessionId) {
    const session = await deps.getSession(sessionId);
    if (!session) throw new Error(`Display session not found: ${sessionId}`);
    if (!deps.sessionUsable(session, String(ctx.auth.userId))) throw new Error('This display session has expired or belongs to someone else. Open the console again.');
    if (!(await deps.hasPermission(ctx.auth, session.permission, session.serverId))) throw new Error('Not permitted: the console permission for this server is no longer held.');
    return {
      serverId: session.serverId, vmId: session.vmId, permission: session.permission,
      endpoint: sessionEndpoint(session),
    };
  }
  const serverId = typeof args.server_id === 'string' ? args.server_id.trim() : '';
  const vmId = typeof args.vm_id === 'string' ? args.vm_id.trim() : '';
  if (!serverId || !vmId) throw new Error('Pass session_id, or both server_id and vm_id.');
  const provider = await deps.resolveProvider({ serverId, vmId, widgetType: typeof args.widget_type === 'string' ? args.widget_type : undefined, actionId: typeof args.action_id === 'string' ? args.action_id : undefined });
  if (!(await deps.hasPermission(ctx.auth, provider.permission, serverId))) throw new Error('Not permitted: this server does not grant the console permission.');
  const run = await deps.runProvider(serverId, provider, { [provider.action.target && 'param' in provider.action.target ? provider.action.target.param : 'id']: vmId });
  if (!run.ok || !run.endpoint) throw new Error(run.error || 'The display script did not return an endpoint.');
  return { serverId, vmId, endpoint: run.endpoint, permission: provider.permission };
}

async function driverFor(ctx: DisplayContext, args: Record<string, unknown>, deps: DisplayDeps) {
  const target = await resolveTarget(ctx, args, deps);
  const driver = await deps.getDriver({ principal: String(ctx.auth.userId), serverId: target.serverId, vmId: target.vmId, endpoint: target.endpoint });
  return { target, driver };
}

async function auditInput(ctx: DisplayContext, deps: DisplayDeps, serverId: string, action: string, details: string): Promise<void> {
  await deps.audit({ userId: ctx.auth.userId, serverId, action, status: 'success', details: details.slice(0, 500), ipAddress: ctx.ip });
}

export async function callDisplayTool(ctx: DisplayContext, tool: CatalogTool, args: Record<string, unknown>): Promise<ToolResult> {
  return callDisplayToolWithDeps(ctx, tool, args, defaultDeps);
}

export async function callDisplayToolWithDeps(ctx: DisplayContext, tool: CatalogTool, args: Record<string, unknown>, deps: DisplayDeps): Promise<ToolResult> {
  try {
    switch (tool.coreName) {
      case 'display_screenshot': {
        const { target, driver } = await driverFor(ctx, args, deps);
        const maxWidth = args.max_width === undefined ? undefined : requiredInt(args, 'max_width', 64, 4096);
        const shot = await driver.screenshot(maxWidth);
        await auditInput(ctx, deps, target.serverId, 'display.screenshot', `target ${target.vmId}: ${shot.width}x${shot.height} (screen ${shot.screenWidth}x${shot.screenHeight})`);
        return {
          content: [
            { type: 'text', text: `Screenshot of ${target.vmId}: ${shot.width}x${shot.height} px (screen ${shot.screenWidth}x${shot.screenHeight}). Coordinates you pass to display_click/move/scroll are in this image.` },
            { type: 'image', data: shot.png.toString('base64'), mimeType: 'image/png' },
          ],
          structuredContent: { width: shot.width, height: shot.height, screen_width: shot.screenWidth, screen_height: shot.screenHeight },
        };
      }
      case 'display_click': {
        const x = requiredInt(args, 'x', 0, 100000);
        const y = requiredInt(args, 'y', 0, 100000);
        const button = args.button === 'right' || args.button === 'middle' ? args.button : 'left';
        const double = args.double === true;
        const { target, driver } = await driverFor(ctx, args, deps);
        await driver.click(x, y, button, double);
        await auditInput(ctx, deps, target.serverId, 'display.input', `${target.vmId}: click ${button}${double ? ' (double)' : ''} at ${x},${y}`);
        return textResult(`Clicked ${button}${double ? ' (double)' : ''} at ${x},${y}. Take another screenshot to confirm.`, { action: 'click', x, y, button, double });
      }
      case 'display_move': {
        const x = requiredInt(args, 'x', 0, 100000);
        const y = requiredInt(args, 'y', 0, 100000);
        const { target, driver } = await driverFor(ctx, args, deps);
        await driver.move(x, y);
        await auditInput(ctx, deps, target.serverId, 'display.input', `${target.vmId}: move to ${x},${y}`);
        return textResult(`Moved the pointer to ${x},${y}.`, { action: 'move', x, y });
      }
      case 'display_scroll': {
        const x = requiredInt(args, 'x', 0, 100000);
        const y = requiredInt(args, 'y', 0, 100000);
        const dy = requiredInt(args, 'dy', -100, 100);
        const { target, driver } = await driverFor(ctx, args, deps);
        await driver.scroll(x, y, dy);
        await auditInput(ctx, deps, target.serverId, 'display.input', `${target.vmId}: scroll ${dy} at ${x},${y}`);
        return textResult(`Scrolled ${dy > 0 ? 'down' : 'up'} by ${Math.abs(dy)} at ${x},${y}.`, { action: 'scroll', x, y, dy });
      }
      case 'display_type': {
        const text = optionalText(args, 'text', 4000);
        const secretRef = optionalText(args, 'secret', 200);
        if ((text === null) === (secretRef === null)) throw new Error('Pass exactly one of text or secret.');
        const target = await resolveTarget(ctx, args, deps);
        let typed = text as string;
        let secretName: string | null = null;
        if (secretRef !== null) {
          const resolved = await deps.resolveSecret(secretRef, {
            sink: 'display.type', serverId: target.serverId, target: target.vmId, principal: ctx.auth, ip: ctx.ip,
          });
          typed = resolved.value;
          secretName = resolved.name;
        }
        const driver = await deps.getDriver({ principal: String(ctx.auth.userId), serverId: target.serverId, vmId: target.vmId, endpoint: target.endpoint });
        try {
          await driver.type(typed);
        } catch (err) {
          // Never let a driver's error carry the value (or a character of it) back to the caller.
          if (secretName) throw new Error('The secret could not be typed. Take a screenshot to see the console state.');
          throw err;
        }
        if (secretName) {
          await auditInput(ctx, deps, target.serverId, 'display.input', `${target.vmId}: typed secret ${secretName} (${typed.length} characters)`);
          return textResult(
            `Typed secret ${secretName} (${typed.length} characters). The value is not included in this response. Take another screenshot to confirm.`,
            { action: 'type', secret: secretName, length: typed.length },
          );
        }
        // The text itself may be a password or another secret: only its length is written to the audit log.
        await auditInput(ctx, deps, target.serverId, 'display.input', `${target.vmId}: type ${typed.length} characters`);
        return textResult(`Typed ${typed.length} characters. Take another screenshot to confirm.`, { action: 'type', length: typed.length });
      }
      case 'display_key': {
        const keys = requiredText(args, 'keys', 200);
        const { target, driver } = await driverFor(ctx, args, deps);
        // A single printable character is typed as one VK keyseq batch, not logged as a raw key; named combinations keep
        // their current key-event path and audit text. Ctrl+Alt+Del uses the provider's dedicated action.
        if (isCtrlAltDelete(keys)) await driver.ctrlAltDel();
        else if (isSinglePrintableKey(keys)) await driver.type(keys);
        else await driver.key(keys);
        await auditInput(ctx, deps, target.serverId, 'display.input', `${target.vmId}: ${keyAuditText(keys)}`);
        return textResult(`Pressed ${keys}. Take another screenshot to confirm.`, { action: 'key', keys });
      }
      default:
        return errorResult(`Unknown display tool: ${tool.name}`);
    }
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}
