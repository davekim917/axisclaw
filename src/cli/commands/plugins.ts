import {
  formatPluginUpdateReport,
  runPluginUpdatesNow,
  summarizePluginUpdate,
  type PluginUpdateReport,
} from '../../plugin-updater.js';
import { register } from '../registry.js';

register<Record<string, never>, PluginUpdateReport>({
  name: 'plugins-update',
  action: 'plugins.update',
  description:
    'Run the hourly plugin update now in the host: pull ~/plugins, install changed dependencies, install and trust ' +
    'Bootstrap plugins in each host Codex home, update host Claude plugins. Joins a run already in progress. Exits ' +
    'non-zero when any step failed or a plugin was left out. OPERATOR-ONLY.',
  access: 'open',
  hostOnly: true,
  parseArgs: (raw) => {
    const given = Object.keys(raw);
    if (given.length)
      throw new Error(`plugins update takes no arguments, got ${given.map((k) => '--' + k).join(', ')}`);
    return {};
  },
  handler: async () => summarizePluginUpdate(await runPluginUpdatesNow()),
  formatHuman: formatPluginUpdateReport,
  failure: (report) => (report.failed ? 'the plugin update reported failures' : null),
});
