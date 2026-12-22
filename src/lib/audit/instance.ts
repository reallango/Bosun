/**
 * The optional test-lab instance label: one id that groups everything one throwaway set of VMs did, so the audit log
 * can be searched for that instance alone. It is written to the audit details as `instance_id` and is a label only; it
 * never changes who may do anything.
 */
export const INSTANCE_ID_PATTERN = '^[a-z0-9][a-z0-9._-]{0,63}$';
const INSTANCE_ID_RE = new RegExp(INSTANCE_ID_PATTERN);

export const INSTANCE_ID_MESSAGE =
  'instance_id must be 1 to 64 characters: lower-case letters, digits, dot, underscore or dash, starting with a letter or digit';

/** A message when the optional `instance_id` is present but malformed; null when it is absent or valid. */
export function instanceIdProblem(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !INSTANCE_ID_RE.test(value)) return INSTANCE_ID_MESSAGE;
  return null;
}

/** The details fields to add when an instance label was given. */
export function instanceDetail(instanceId: string | null | undefined): Record<string, string> {
  return instanceId ? { instance_id: instanceId } : {};
}

/**
 * The exact JSON text a stamped details object carries, for the audit filter. An id cannot contain a quote, and every
 * quote inside a JSON string is escaped, so this matches the JSON key `instance_id` with that value and never the id
 * inside another field.
 */
export function instanceDetailNeedle(instanceId: string): string {
  return `"instance_id":${JSON.stringify(instanceId)}`;
}
