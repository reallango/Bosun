'use strict';

/**
 * Validation for the phase-3 `os.json` sections: power, Wake-on-LAN and detection.
 * Kept beside the loader so `validateOsManifest` stays one call away from every rule.
 *
 * Returns the first problem as a string, or null when the sections are valid.
 */

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

function validatePower(power) {
  if (!isObject(power)) return 'power is required';
  if (!isNonEmptyString(power.shutdown)) return 'power.shutdown must be a non-empty string';
  if (!isNonEmptyString(power.restart)) return 'power.restart must be a non-empty string';
  if (power.noSudoMarker !== undefined && typeof power.noSudoMarker !== 'string') {
    return 'power.noSudoMarker must be a string';
  }
  return null;
}

function validateWolPlan(plan, i) {
  if (!isObject(plan)) return `wol.installPlans[${i}] must be an object`;
  if (!isObject(plan.match)) return `wol.installPlans[${i}].match is required`;
  const hasTypes = plan.match.osTypes !== undefined;
  const hasDefault = plan.match.default !== undefined;
  if (hasTypes === hasDefault) return `wol.installPlans[${i}].match needs osTypes or default, not both`;
  if (hasTypes) {
    if (!Array.isArray(plan.match.osTypes) || plan.match.osTypes.length === 0
      || plan.match.osTypes.some(type => !isNonEmptyString(type))) {
      return `wol.installPlans[${i}].match.osTypes must be a non-empty list of strings`;
    }
  } else if (plan.match.default !== true) {
    return `wol.installPlans[${i}].match.default must be true`;
  }
  if (typeof plan.canInstall !== 'boolean') return `wol.installPlans[${i}].canInstall must be true or false`;
  if (plan.canInstall && !isNonEmptyString(plan.command)) {
    return `wol.installPlans[${i}].command is required when canInstall is true`;
  }
  if (!plan.canInstall && plan.command !== null) {
    return `wol.installPlans[${i}].command must be null when canInstall is false`;
  }
  if (plan.label !== undefined && typeof plan.label !== 'string') {
    return `wol.installPlans[${i}].label must be a string`;
  }
  if (plan.note !== undefined && typeof plan.note !== 'string') {
    return `wol.installPlans[${i}].note must be a string`;
  }
  return null;
}

function validateWol(wol) {
  if (!isObject(wol)) return 'wol is required';
  if (!isNonEmptyString(wol.check)) return 'wol.check must be a non-empty string';
  if (!Array.isArray(wol.installPlans) || wol.installPlans.length === 0) {
    return 'wol.installPlans must be a non-empty list';
  }
  let defaults = 0;
  for (let i = 0; i < wol.installPlans.length; i += 1) {
    const problem = validateWolPlan(wol.installPlans[i], i);
    if (problem) return problem;
    if (wol.installPlans[i].match.default === true) defaults += 1;
  }
  if (defaults !== 1) return 'wol.installPlans must have exactly one default plan';
  if (wol.installPlans[wol.installPlans.length - 1].match.default !== true) {
    return 'the default wol.installPlans entry must be last';
  }
  if (wol.install !== undefined) {
    if (!isObject(wol.install)) return 'wol.install must be an object';
    if (!isNonEmptyString(wol.install.rootCheck)) return 'wol.install.rootCheck must be a non-empty string';
    if (wol.install.sudoPrefix !== undefined && typeof wol.install.sudoPrefix !== 'string') {
      return 'wol.install.sudoPrefix must be a string';
    }
  }
  return null;
}

function validateDetect(detect) {
  if (!isObject(detect)) return 'detect is required';
  if (!isNonEmptyString(detect.script) || !SAFE_FILE_RE.test(detect.script)) {
    return 'detect.script must be a package file name';
  }
  if (detect.format !== undefined && detect.format !== 'key-value') {
    return 'detect.format must be key-value';
  }
  return null;
}

/**
 * @param {unknown} manifest a parsed os.json
 * @returns {string | null} the first problem, or null when the power, wol and detect sections are valid
 */
function validateDetectPowerSection(manifest) {
  if (!isObject(manifest)) return 'the manifest is not an object';
  return validatePower(manifest.power) || validateWol(manifest.wol) || validateDetect(manifest.detect);
}

module.exports = { validateDetectPowerSection };
