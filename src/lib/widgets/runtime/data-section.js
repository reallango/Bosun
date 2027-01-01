'use strict';

/**
 * The snapshot section a widget's data lives in, in plain CommonJS so the poller and the web app agree (the camera
 * recorder reads a widget's stored data to decide whether to record, and the poller writes it).
 *
 * A command-sourced widget keeps one section per type, or one per widget when its arguments, interval or `when` come
 * from its own settings; a snapshot section is shared by every widget that reads it.
 */

/**
 * @param {string} type the widget type
 * @param {{ source?: string, section?: string, script?: unknown, cacheSecFrom?: unknown, args?: Record<string, unknown>, when?: unknown }} ds the widget's `data`
 * @param {string} [instanceId]
 * @returns {string}
 */
function dataSectionFor(type, ds, instanceId) {
  if (!ds || ds.source !== 'command') return `pkg:${type}:snapshot`;
  const perInstance = !!ds.script && !!(ds.cacheSecFrom || (ds.args && Object.keys(ds.args).length) || ds.when);
  return perInstance && instanceId ? `pkg:${type}#${instanceId}` : `pkg:${type}`;
}

/**
 * The section holding the data a widget of `type` currently shows: the command section of a script-sourced widget, or
 * the snapshot section it reads (with extras, its own section is the main one).
 */
function widgetDataSection(type, spec, instanceId) {
  const ds = (spec && spec.data) || {};
  if (ds.source === 'snapshot') return String(ds.section || '');
  return dataSectionFor(type, ds, instanceId);
}

module.exports = { dataSectionFor, widgetDataSection };
