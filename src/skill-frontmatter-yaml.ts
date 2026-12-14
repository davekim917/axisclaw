import YAML from 'yaml';

export function parseYaml(text: string): unknown {
  return YAML.parse(text, { uniqueKeys: false, merge: true });
}
