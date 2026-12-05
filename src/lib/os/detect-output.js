'use strict';

/**
 * Parse the canonical `key=value` lines an OS package's detection script prints into the fields Bosun stores.
 * The parser is deliberately OS-agnostic: the package decides how to find the values, core only reads the shape.
 *
 * Plain CommonJS so the parser has one implementation and is unit-tested directly.
 */

const DEFAULTS = {
  os_type: '',
  os_version: '',
  os_codename: '',
  kernel_version: '',
  cpu_model: 'Unknown',
  cpu_cores: 1,
  total_ram_mb: 0,
};

/**
 * @param {unknown} text the script's stdout
 * @param {Partial<typeof DEFAULTS>} [defaults] values to use for keys the script did not print
 * @returns {typeof DEFAULTS}
 */
function parseDetectOutput(text, defaults) {
  const out = { ...DEFAULTS, ...(defaults || {}) };
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    switch (key) {
      case 'os_type': out.os_type = value; break;
      case 'os_version': out.os_version = value; break;
      case 'os_codename': out.os_codename = value; break;
      case 'kernel_version': out.kernel_version = value; break;
      case 'cpu_model': out.cpu_model = value || 'Unknown'; break;
      case 'cpu_cores': {
        const n = parseInt(value, 10);
        out.cpu_cores = Number.isFinite(n) ? n : 1;
        break;
      }
      case 'total_ram_mb': {
        const n = parseInt(value, 10);
        out.total_ram_mb = Number.isFinite(n) ? n : 0;
        break;
      }
      default: break;
    }
  }
  return out;
}

module.exports = { DEFAULTS, parseDetectOutput };
