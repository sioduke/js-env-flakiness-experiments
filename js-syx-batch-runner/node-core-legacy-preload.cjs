'use strict';

const path = require('node:path');

// Modern Node.js versions expose globals that did not exist when these
// historical Node.js test helpers were written. Allow only this explicit
// list, and only when each global is present in the current runtime.
const modernGlobalNames = [
  'structuredClone',
  'atob',
  'btoa',
  'performance',
  'fetch',
  'crypto',
  'navigator',
  'sessionStorage',
  'queueMicrotask',
];

// Load the test helper from the checked-out historical Node.js source tree.
// Some revisions expose this object through a Proxy that rejects unknown
// properties. In particular, do not probe `common.globalCheck`: it is not a
// supported property in those revisions and such a read itself throws.
const common = require(path.join(process.cwd(), 'test', 'common'));

// The selected historical revisions provide this explicit API. Using it
// avoids changing or disabling the helper's global-leak check wholesale.
if (typeof common.allowGlobals !== 'function') {
  throw new Error(
    'Unsupported Node.js test/common helper: expected allowGlobals(...values)',
  );
}

const availableModernGlobalNames = modernGlobalNames.filter((name) =>
  name in globalThis,
);
const modernGlobalValues = availableModernGlobalNames.map((name) =>
  globalThis[name],
);

common.allowGlobals(...modernGlobalValues);
process.stderr.write(
  `[js-syx] Allowed modern Node.js globals in legacy leak check: ${availableModernGlobalNames.join(', ')}\n`,
);

// Ensure child Node.js processes spawned by test-process-env.js inherit this
// preload. The historical test launches a child using process.execPath without
// forwarding process.execArgv.
const preloadPath = __filename;
const escapedPreloadPath = preloadPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const requireOption = `--require="${escapedPreloadPath}"`;
const currentNodeOptions = process.env.NODE_OPTIONS || '';
if (!currentNodeOptions.includes(preloadPath)) {
  process.env.NODE_OPTIONS = [currentNodeOptions, requireOption]
    .filter(Boolean)
    .join(' ');
}
