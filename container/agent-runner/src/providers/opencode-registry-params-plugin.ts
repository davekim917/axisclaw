import { constrainRegistryParams, type ChatParamsInput, type ChatParamsOutput } from './opencode-custom-providers.js';

// OpenCode calls every export of a plugin file as a plugin, so this file exports the plugin alone.
export const RegistryParams = async () => ({
  'chat.params': async (input: ChatParamsInput, output: ChatParamsOutput) => constrainRegistryParams(input, output),
});
