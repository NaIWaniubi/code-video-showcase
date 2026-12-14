/** Stable S1 browser profile/session API. */
export {
  BROWSER_STATE_VERSION,
  PROFILE_NAME_RE,
  BrowserError,
  browserPaths,
  browserProfileCacheRoot,
  browserUserDataDir,
  createBrowserProfile,
  deleteBrowserProfile,
  listBrowserProfiles,
} from './profile.mjs';

export {
  openBrowserSession,
  restoreBrowserSession,
  saveBrowserSession,
  closeBrowserSession,
  readBrowserSessionStatus,
  listBrowserSessions,
  validateBrowserUrl,
} from './session.mjs';

export {
  readBrowserHistory,
  appendBrowserHistory,
  flushBrowserHistory,
  searchBrowserHistory,
  clearBrowserHistory,
  redactBrowserUrl,
} from './history.mjs';

export {
  createPinnedNetworkGuard,
  isPrivateNetworkAddress,
} from './network-guard.mjs';
