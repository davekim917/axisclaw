/**
 * Command barrel — populates the registry before the CLI server starts.
 *
 * Resource definitions register their CRUD commands on import.
 * Help commands are registered after resources are loaded.
 */
import '../resources/index.js';
import './slack-workspaces.js';
import './storage.js';
import './fleet-probe.js';
import './plugins.js';
import './outside-bots.js';
import { registerResourceHelpCommands } from './help.js';

registerResourceHelpCommands();
