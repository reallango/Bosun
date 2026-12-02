/**
 * Secrets in what a dataset returns to a person (REST screens and MCP tools). By default every secret-looking value is replaced
 * by a sealed placeholder bound to the server and the dataset's target (see sealed-secrets), so an edit screen can send it back
 * and the action puts the real value in again. `reveal_secrets: true` returns the real values instead: only for a dataset whose
 * permission is not a view permission (seeing a container's settings already needs the right to change it), and every reveal
 * is written to the audit log. Internal callers (imports, schedules) use loadDataset directly and get the real values.
 */
import { getMasterKey } from '@/lib/secrets';
import { logAudit, AuditActions } from '@/lib/audit/logger';
import { sealDeep, unsealDeep, hasSealed, hasSecretHandleValue, SECRET_HANDLE_REFUSED, type SealScope } from './sealed-secrets';

export { REVEAL_ARG, targetName, takeReveal, revealAllowed } from './sealed-secrets';

function masterKey(): string {
  const k = getMasterKey() as string | null | undefined;
  if (!k) throw new Error('The master key is not available');
  return k;
}

/** The data as a person may see it: secrets sealed. */
export function sealForViewer<T>(data: T, scope: SealScope): T {
  return sealDeep(data, scope, masterKey());
}

/** Record a reveal in the audit log. */
export async function auditReveal(userId: string, serverId: string, widgetType: string, datasetId: string, target: string, ip?: string): Promise<void> {
  await logAudit({
    userId, serverId, action: AuditActions.WIDGET_SECRETS_REVEAL, status: 'success',
    details: JSON.stringify({ widget: widgetType, dataset: datasetId, ...(target ? { target } : {}) }), ...(ip ? { ipAddress: ip } : {}),
  });
}

/**
 * Action parameters with sealed placeholders opened again for this server and target. Returns the opened values too, so the
 * job log can hide them. Throws an Error with a message for the person when a placeholder cannot be used here.
 */
export function unsealParams<T>(params: T, scope: SealScope): { params: T; opened: string[] } {
  // A secret handle is resolved only by a core-approved sink. Passing one here (an action parameter, a dataset
  // argument, a stack env value) is refused instead of being handed to a script as literal text.
  if (hasSecretHandleValue(params)) throw new Error(SECRET_HANDLE_REFUSED);
  if (!hasSealed(params)) return { params, opened: [] };
  const opened: string[] = [];
  return { params: unsealDeep(params, scope, masterKey(), opened), opened };
}
