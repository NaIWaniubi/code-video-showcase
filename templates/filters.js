import {
  FILTER_PRESETS, FILTER_TYPES, getFilterPreset, normalizeFilterStack,
  validateFilterStack, applyFilterStack, ffmpegFilterGraph, filterStackIdentity,
} from '../lib/filters/index.mjs';

window.CVS_FILTERS = Object.freeze({
  FILTER_PRESETS, FILTER_TYPES, getFilterPreset, normalizeFilterStack,
  validateFilterStack, applyFilterStack, ffmpegFilterGraph, filterStackIdentity,
});
