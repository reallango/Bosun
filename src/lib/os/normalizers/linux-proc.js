'use strict';

/** The existing Linux parsers, unchanged (the legacy module is the oracle until phase 7 removes it). */

const linux = require('../../collect/linux');

module.exports = {
  name: 'linux-proc',
  splitSections: linux.splitSections,
  buildSnapshot: linux.buildSnapshot,
};
