'use strict';

/**
 * The cameras a set of widget instances offers (level 36), worked out from what the database already holds: the widget
 * spec, the package's files and the instance's settings. Plain CommonJS with nothing but the pure helpers, so the
 * poller, the routes and the tests share it.
 *
 * A widget without a `camera` costs nothing: no query, no host process, no timer. A camera whose `when` does not hold
 * for its instance is not offered at all.
 */

const { scriptSource } = require('../../collect/package-state');
const { cameraApplies, recordApplies, recordSettings, cameraArgs, cameraKey } = require('./settings');
const { widgetDataSection } = require('../runtime/data-section');

function parseJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * The cameras declared by the widgets in `rows` (`{ type, spec, files, widget_id, config }`), one per instance.
 * A malformed spec, a camera without its script or a package that does not hold the script is skipped.
 * @param {any[]} rows
 * @returns {any[]}
 */
function camerasFrom(rows) {
  const out = [];
  for (const row of rows || []) {
    const spec = parseJson(row.spec);
    const camera = spec && spec.camera;
    if (!isObj(camera) || typeof camera.script !== 'string' || !camera.script) continue;
    const script = scriptSource(spec, camera.script, row.files);
    if (!script) continue;
    const config = parseJson(row.config);
    out.push({
      type: String(row.type),
      instanceId: row.widget_id === undefined || row.widget_id === null ? null : String(row.widget_id),
      packageId: String(row.package_id || ''),
      camera, script, spec,
      config: isObj(config) ? config : {},
      status: typeof camera.status === 'string' ? camera.status : null,
    });
  }
  return out;
}

/**
 * The camera target of one instance, or null when its camera does not apply to this server. Two instances of the same
 * camera resolve to the same `key`, so they share one recorder, one store and one live process.
 *
 * `known: true` ignores `when`: the recording engine asks for every configured camera, switched off or not, so the
 * history of a camera that is switched off ages out instead of being deleted with its folder.
 * @param {any} declared one entry of `camerasFrom`
 * @param {{ serverId: string, server?: Record<string, unknown>, data?: unknown }} ctx
 * @param {{ known?: boolean }} [opts]
 */
function cameraTarget(declared, ctx, opts = {}) {
  const applies = cameraApplies(declared.camera, declared.config, ctx.server);
  if (!applies && !opts.known) return null;
  const args = cameraArgs(declared.camera.args, declared.script.params, declared.config);
  const settings = recordSettings(declared.camera.record, { data: ctx.data, config: declared.config });
  return {
    serverId: ctx.serverId,
    widgetType: declared.type,
    instanceId: declared.instanceId,
    packageId: declared.packageId,
    scriptId: String(declared.camera.script),
    as: declared.script.as,
    texts: declared.script.texts,
    params: declared.script.params,
    args,
    settings,
    record: applies && recordApplies(declared.camera.record, { data: ctx.data, config: declared.config }),
    applies,
    permission: declared.camera.permission,
    status: declared.status,
    dataSection: widgetDataSection(declared.type, declared.spec, declared.instanceId),
    key: cameraKey({ serverId: ctx.serverId, widgetType: declared.type, args }),
  };
}

module.exports = { camerasFrom, cameraTarget, parseJson };
