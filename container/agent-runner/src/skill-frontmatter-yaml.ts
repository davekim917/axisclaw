export function parseYaml(text: string): unknown {
  return Bun.YAML.parse(text);
}
