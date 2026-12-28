/**
 * A message that says the item (or its parent) is not there, as opposed to a refusal to look at it. A broken jail is a
 * misconfiguration, not a missing item, even though its wording contains "does not exist".
 */
export function absentMessage(message: string): boolean {
  if (/allowed folder/i.test(message)) return false;
  return /does not exist|not a folder|no such file|cannot find|not found|ENOENT/i.test(message);
}

/** True when an error is a definite "it is not there"; every other error must stay an error. This is deliberately
 * narrower than {@link absentMessage}: a generic "not found" can name a host or a service, not the file, and must not
 * turn a failed probe into "different storage". */
export function isAbsentError(err: unknown): boolean {
  if (!(err instanceof Error) || /allowed folder/i.test(err.message)) return false;
  return /does not exist|no such file|cannot find|ENOENT/i.test(err.message);
}
