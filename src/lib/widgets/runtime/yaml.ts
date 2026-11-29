/**
 * A live YAML check for editor text areas (spec level 14): the first problem js-yaml finds, with the line it is on.
 * The text is never executed; it is only parsed. Pure.
 */
import { load } from 'js-yaml';

export interface YamlProblem { line: number; message: string }

const MAX_TEXT = 65536;

/** The problems of a YAML text: at most the first one (the parser stops at the first mistake). */
export function yamlProblems(text: string): YamlProblem[] {
  if (text.trim() === '') return [];
  if (text.length > MAX_TEXT) return [{ line: 1, message: 'The text is too long (65536 characters at most).' }];
  try {
    const doc = load(text);
    if (doc !== null && doc !== undefined && (typeof doc !== 'object' || Array.isArray(doc))) {
      return [{ line: 1, message: 'A compose file starts with "services:".' }];
    }
    return [];
  } catch (err) {
    const e = err as { mark?: { line?: number }; reason?: string; message?: string };
    const line = typeof e.mark?.line === 'number' ? e.mark.line + 1 : 1;
    const reason = (e.reason ?? e.message ?? 'This is not valid YAML.').split('\n')[0].trim();
    return [{ line, message: reason.length > 200 ? `${reason.slice(0, 200)}…` : reason }];
  }
}
