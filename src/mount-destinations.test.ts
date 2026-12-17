import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mountDestinationProblems } from './mount-destinations.js';

let root: string;
beforeEach(() => {
  root = uniqueTmpRoot('mount-destinations-test');
  fs.mkdirSync(path.join(root, 'session'), { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const session = () => ({ hostPath: path.join(root, 'session'), containerPath: '/workspace' });

describe('mountDestinationProblems', () => {
  it('passes a destination whose components do not exist yet, which Docker creates inside the parent bind', () => {
    expect(mountDestinationProblems([session(), { hostPath: '/src', containerPath: '/workspace/a/b' }])).toEqual([]);
  });

  it('names a component that must be a directory and is a file', () => {
    fs.writeFileSync(path.join(root, 'session', 'project'), '');
    expect(
      mountDestinationProblems([session(), { hostPath: '/src', containerPath: '/workspace/project/src' }]),
    ).toEqual([`/workspace/project/src: ${path.join(root, 'session', 'project')} is not a directory`]);
  });

  it('names a destination below a file bind, which has no directory to hold it', () => {
    const file = path.join(root, 'config.json');
    fs.writeFileSync(file, '{}');
    expect(
      mountDestinationProblems([
        { hostPath: file, containerPath: '/workspace/config.json' },
        { hostPath: '/src', containerPath: '/workspace/config.json/inner' },
      ]),
    ).toEqual([`/workspace/config.json/inner: ${file} is not a directory`]);
  });

  it('finds the enclosing bind of a destination spelled with repeated separators and dot components, as Docker does', () => {
    const inner = path.join(root, 'inner');
    fs.mkdirSync(inner);
    fs.symlinkSync('/app', path.join(inner, 'x'));
    expect(
      mountDestinationProblems([
        session(),
        { hostPath: inner, containerPath: '/workspace/extra/a' },
        { hostPath: '/src', containerPath: '/workspace/extra//a/./x' },
      ]),
    ).toEqual([`/workspace/extra/a/x: ${path.join(inner, 'x')} is a link to /app`]);
  });

  it('names a link at a channel-instructions file destination by itself, without the spawn-time skip', () => {
    fs.mkdirSync(path.join(root, 'session', 'channel-instructions'));
    fs.symlinkSync('/app/src/index.ts', path.join(root, 'session', 'channel-instructions', 'x.md'));
    expect(
      mountDestinationProblems([
        session(),
        { hostPath: '/src', containerPath: '/workspace/channel-instructions/x.md' },
      ]),
    ).toEqual([
      `/workspace/channel-instructions/x.md: ${path.join(root, 'session', 'channel-instructions', 'x.md')} is a link to /app/src/index.ts`,
    ]);
  });
});
