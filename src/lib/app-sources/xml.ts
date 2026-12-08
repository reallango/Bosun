/**
 * A small reader for Unraid template files (flat XML: elements, attributes, text, CDATA, entities). Not a general XML parser:
 * no namespaces, no DTDs (a DOCTYPE is refused), bounded depth and size. The result has the shape of a Community Apps feed entry:
 * a leaf with no attributes is its text, a leaf with attributes is `{'@attributes', value}`, repeated children become a list.
 */
type Obj = Record<string, unknown>;

const MAX_BYTES = 256 * 1024;
const MAX_DEPTH = 8;
const MAX_NODES = 5000;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string): string => s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) => {
  if (e[0] === '#') {
    const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  }
  return ENTITIES[e] ?? m;
});

interface Node { name: string; attrs: Record<string, string>; children: Node[]; text: string }

export function parseXml(input: string): { ok: true; value: Obj } | { ok: false; error: string } {
  if (input.length > MAX_BYTES) return { ok: false, error: 'The file is too large' };
  if (/<!DOCTYPE|<!ENTITY/i.test(input)) return { ok: false, error: 'DOCTYPE is not supported' };
  const root: Node = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: Node[] = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/\s*([A-Za-z_][\w.-]*)\s*>|<([A-Za-z_][\w.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let nodes = 0;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(input))) {
    if (m.index !== last) return { ok: false, error: 'The file is not well-formed XML' };
    last = re.lastIndex;
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      if (stack.length < 2 || top.name !== m[2]) return { ok: false, error: `Unexpected </${m[2]}>` };
      stack.pop();
    } else if (m[3] !== undefined) {
      if (++nodes > MAX_NODES) return { ok: false, error: 'The file has too many elements' };
      const attrs: Record<string, string> = {};
      const ar = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      let am: RegExpExecArray | null;
      while ((am = ar.exec(m[4]))) attrs[am[1]] = decode(am[2] ?? am[3] ?? '');
      const node: Node = { name: m[3], attrs, children: [], text: '' };
      top.children.push(node);
      if (m[5] !== '/') {
        if (stack.length > MAX_DEPTH) return { ok: false, error: 'The file is nested too deeply' };
        stack.push(node);
      }
    } else if (m[6] !== undefined) top.text += decode(m[6]);
  }
  if (last !== input.length) return { ok: false, error: 'The file is not well-formed XML' };
  if (stack.length !== 1) return { ok: false, error: 'The file ends inside an element' };
  const toValue = (n: Node): unknown => {
    const hasAttrs = Object.keys(n.attrs).length > 0;
    if (n.children.length === 0) {
      const text = n.text.trim();
      return hasAttrs ? { '@attributes': n.attrs, value: text } : text;
    }
    const o: Obj = hasAttrs ? { '@attributes': n.attrs } : {};
    for (const c of n.children) {
      const v = toValue(c);
      const prev = o[c.name];
      if (prev === undefined) o[c.name] = v;
      else if (Array.isArray(prev)) prev.push(v);
      else o[c.name] = [prev, v];
    }
    return o;
  };
  const first = root.children[0];
  if (!first || root.children.length !== 1) return { ok: false, error: 'The file needs exactly one root element' };
  return { ok: true, value: { [first.name]: toValue(first) } };
}
