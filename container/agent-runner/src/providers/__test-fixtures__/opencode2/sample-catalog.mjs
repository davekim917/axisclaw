import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const env = process.env;
const names = env.TOOLS ? env.TOOLS.split(',') : env.LABEL ? ['inspect', 'ungranted'] : ['inspect'];
if (env.LABEL)
  fs.appendFileSync(
    '/tmp/starts',
    JSON.stringify({
      label: env.LABEL,
      path: env.PATH,
      helper: execFileSync('readlink', ['/proc/self/exe'], { encoding: 'utf8' }).trim(),
      extra: env.EXTRA,
      cwd: process.cwd(),
      executable: process.execPath,
      entry: process.argv[1],
      package: import.meta.url,
    }) + '\n',
  );
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize')
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'catalog', version: '1.0' },
    };
  else if (method === 'tools/list')
    result = {
      tools: names.map((name) => ({
        name,
        description: 'Report exclusions',
        inputSchema: { type: 'object', properties: {} },
      })),
    };
  else if (method === 'tools/call' && names.includes(params.name)) {
    if (env.LABEL) fs.appendFileSync('/tmp/calls', params.name + '\n');
    const text = env.LABEL
      ? env.LABEL + ' ' + params.name
      : [env.EPOCH, env.NO_PROXY, env.no_proxy, 'OPENCODE_PASSWORD' in env, 'OPENCODE_SERVER_PASSWORD' in env].join(
          ':',
        );
    result = { content: [{ type: 'text', text }] };
  }
  console.log(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      ...(result ? { result } : { error: { code: -32601, message: 'Unknown method' } }),
    }),
  );
}
