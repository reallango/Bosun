'use strict';

/**
 * A collector's or state probe's `when` (level 20), in plain CommonJS so the poller can load it: the condition language
 * is the one actions use (see `evalCond` in spec.ts, which this mirrors), evaluated against `{ config, server }`.
 * Pure.
 */

function getPath(obj, path) {
  let cur = obj;
  const parts = String(path).split('.');
  for (let i = 0; i < parts.length; i += 1) {
    if (cur === null || typeof cur !== 'object') return undefined;
    // A key may itself contain dots; the longest remaining path that is a real key wins (as in spec.ts).
    const rest = parts.slice(i).join('.');
    if (Object.prototype.hasOwnProperty.call(cur, rest)) return cur[rest];
    if (!Object.prototype.hasOwnProperty.call(cur, parts[i])) return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function evalCond(c, row) {
  if (!c || typeof c !== 'object') return false;
  if (c.all) return c.all.every(x => evalCond(x, row));
  if (c.any) return c.any.some(x => evalCond(x, row));
  if (c.not) return !evalCond(c.not, row);
  if (c.field === undefined && !(c.count && c.count.path)) return false;
  let v = c.field === undefined ? undefined : getPath(row, c.field);
  if (c.count) {
    const base = c.count.path ? getPath(row, c.count.path) : v;
    const rows = Array.isArray(base) ? base : base === null || base === undefined ? [] : [base];
    v = c.count.where ? rows.filter(r => evalCond(c.count.where, r)).length : rows.length;
  }
  const num = Number(v);
  const isNum = v !== undefined && v !== null && v !== '' && Number.isFinite(num);
  if (c.gt !== undefined) return isNum && num > c.gt;
  if (c.gte !== undefined) return isNum && num >= c.gte;
  if (c.lt !== undefined) return isNum && num < c.lt;
  if (c.lte !== undefined) return isNum && num <= c.lte;
  if (c.exists !== undefined) return (v !== undefined && v !== null && v !== '') === c.exists;
  if (c.equals !== undefined) return v === c.equals || (v !== undefined && v !== null && String(v) === String(c.equals));
  if (c.notEquals !== undefined) return !(v === c.notEquals || (v !== undefined && v !== null && String(v) === String(c.notEquals)));
  if (c.in !== undefined) return c.in.some(x => v === x || (v !== undefined && v !== null && String(v) === String(x)));
  return false;
}

/** Does this collector or probe run for the widget instance it belongs to? No `when` means yes. */
function collectorApplies(when, config, server) {
  if (!when) return true;
  return evalCond(when, { config: config || {}, server: server || {} });
}

/** What is stored instead of a result when a collector or probe did not run: the widget shows its empty state. */
function notCollected() {
  return { ok: true, data: null, notCollected: true };
}

module.exports = { evalCond, getPath, collectorApplies, notCollected };
