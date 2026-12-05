'use strict';

/** The existing Windows parsers, unchanged (the legacy module is the oracle until phase 7 removes it). */

const windows = require('../../collect/windows');

module.exports = {
  name: 'windows-cim',
  splitSections: windows.splitSections,
  buildSnapshot: windows.buildSnapshot,
};
