/**
 * Human text for a failed job or action. Scripts print a JSON error and an `ERROR:` line, and the runner also records
 * stderr with `[error output]` markers. A banner shows the last useful message; the full log stays in Details.
 */
export function stripErrorMarkers(text: string | null | undefined): string {
  return String(text ?? '').replace(/\[error output\]\s*/gi, '').replace(/\r/g, '').trim();
}

/** The last `ERROR:` line, JSON `{ error }` value, or plain line, with markers removed. */
export function humanJobMessage(text: string | null | undefined, fallback = 'The action failed'): string {
  const clean = stripErrorMarkers(text);
  if (!clean) return fallback;
  const lines = clean.split('\n').map(line => line.trim()).filter(Boolean);
  const candidates: { at: number; text: string }[] = [];
  lines.forEach((line, at) => {
    const error = /^ERROR:\s*(.*)$/i.exec(line);
    if (error?.[1]?.trim()) { candidates.push({ at, text: error[1].trim() }); return; }
    if (line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error.trim()) candidates.push({ at, text: parsed.error.trim() });
      } catch { /* not the script's JSON */ }
    }
  });
  const last = candidates[candidates.length - 1];
  if (last) return last.text.slice(0, 500);
  const plain = lines.filter(line => !/^\[step\]|^PROGRESS\s|^DONE\b/i.test(line) && !line.startsWith('{'));
  return (plain[plain.length - 1] || lines[lines.length - 1] || fallback).slice(0, 500);
}
