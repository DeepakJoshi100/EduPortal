// POST /api/admin — single admin API endpoint (action-routed).
// Every action validates the admin session cookie server-side.
import { makeHandler } from './lib/util.js';
import { adminCoreRoutes } from './lib/admin-core.js';
import { adminTestRoutes } from './lib/admin-tests.js';

export default makeHandler({ ...adminCoreRoutes, ...adminTestRoutes });
