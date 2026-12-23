import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { dlopen, ptr } from 'bun:ffi';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { _resetConfig, _setConfigForTest } from '../config.js';
import {
  registerSaveGeneratedImageTool,
  saveGeneratedImage,
  saveGeneratedImageFile,
  type SaveGeneratedImageOptions,
} from './save-generated-image.js';
import type { McpToolDefinition } from './types.js';

const libc = dlopen('libc.so.6', {
  mkfifo: { args: ['ptr', 'u32'], returns: 'i32' },
});

function createFifo(fifoPath: string): void {
  const buf = Buffer.from(`${fifoPath}\0`, 'utf8');
  if (libc.symbols.mkfifo(ptr(buf), 0o600) !== 0) {
    throw new Error(`mkfifo failed for ${fifoPath}`);
  }
}

const CONV_ID = '0f3c2a1e-5b6d-4c7e-8f90-a1b2c3d4e5f6';
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 ', 'ascii'),
]);

function resultText(result: { content: Array<{ text?: string }> }): string {
  return result.content[0]?.text ?? '';
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function expectNoLeakedStaging(dir: string, expectedEntries: readonly string[]): void {
  expect(fs.readdirSync(dir).sort()).toEqual([...expectedEntries].sort());
}

describe('save_generated_image provider-scoped registration', () => {
  afterEach(() => {
    _resetConfig();
  });

  it('registers only for agy and not for claude, codex, or opencode', () => {
    const registered: string[] = [];
    const record = (tools: McpToolDefinition[]) => registered.push(...tools.map((t) => t.tool.name));

    for (const provider of ['claude', 'codex', 'opencode2']) {
      registerSaveGeneratedImageTool(provider, record);
    }
    expect(registered).toEqual([]);

    registerSaveGeneratedImageTool('agy', record);
    expect(registered).toEqual(['save_generated_image']);
  });

  it('reads the provider from config when no explicit provider argument is passed', () => {
    const registered: string[] = [];
    const record = (tools: McpToolDefinition[]) => registered.push(...tools.map((t) => t.tool.name));

    _setConfigForTest({ provider: 'claude' });
    registerSaveGeneratedImageTool(undefined, record);
    expect(registered).toEqual([]);

    _setConfigForTest({ provider: 'agy' });
    registerSaveGeneratedImageTool(undefined, record);
    expect(registered).toEqual(['save_generated_image']);
  });

  it('exposes the expected tool schema and handler refuses invalid source paths', async () => {
    expect(saveGeneratedImage.tool.name).toBe('save_generated_image');
    expect(saveGeneratedImage.tool.inputSchema.required).toEqual(['source', 'destination']);
    const res = await saveGeneratedImage.handler({
      source: '/etc/passwd',
      destination: '/workspace/agent/out.jpg',
    });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
  });
});

describe('save_generated_image', () => {
  let root: string;
  let brainRoot: string;
  let convDir: string;
  let agentDir: string;
  let workgroupDir: string;
  let wgArtifacts: string;
  let localStudio: string;
  let agentArtifacts: string;
  let stillsDir: string;
  let localStills: string;
  let memoryDir: string;
  let opts: SaveGeneratedImageOptions;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'save-gen-img-')));
    brainRoot = path.join(root, 'brain');
    convDir = path.join(brainRoot, CONV_ID);
    agentDir = path.join(root, 'workspace', 'agent');
    workgroupDir = path.join(root, 'workspace', 'workgroup');
    wgArtifacts = path.join(workgroupDir, 'artifacts');
    localStudio = path.join(agentDir, 'content-studio');
    agentArtifacts = path.join(agentDir, 'artifacts');
    stillsDir = path.join(wgArtifacts, 'content-studio', 'solara-launch', 'stills');
    localStills = path.join(localStudio, 'solara-launch', 'stills');
    memoryDir = path.join(workgroupDir, 'memory');

    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(path.join(agentDir, 'stills'), { recursive: true });
    fs.mkdirSync(stillsDir, { recursive: true });
    fs.mkdirSync(localStills, { recursive: true });
    fs.mkdirSync(memoryDir, { recursive: true });

    opts = {
      brainRoot,
      baseDir: agentDir,
      allowedRoots: [wgArtifacts, localStudio, agentArtifacts],
      workspaceRoots: [agentDir, workgroupDir],
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeSource(name: string, bytes: Buffer): string {
    const file = path.join(convDir, name);
    fs.writeFileSync(file, bytes);
    return file;
  }

  describe('happy path', () => {
    it.each([
      ['JPEG (.jpg)', 'shot_one_1795662701105.jpg', JPEG_BYTES, 's01.jpg', 'JPEG'],
      ['JPEG (.jpeg)', 'shot_two_1795662701106.jpeg', JPEG_BYTES, 's02.jpeg', 'JPEG'],
      ['JPEG (.jpg -> .jpeg)', 'shot_three_1795662701107.jpg', JPEG_BYTES, 's03.jpeg', 'JPEG'],
      ['PNG (.png)', 'keyframe_42.png', PNG_BYTES, 's04.png', 'PNG'],
      ['WebP (.webp)', 'product_plate_99.webp', WEBP_BYTES, 's05.webp', 'WebP'],
    ])(
      'saves %s to an absolute destination with identical bytes and digest',
      (_label, srcName, bytes, destName, fmt) => {
        const source = writeSource(srcName, bytes);
        const destination = path.join(stillsDir, destName);

        const result = saveGeneratedImageFile({ source, destination }, opts);
        expect(result.isError).toBeUndefined();
        const text = resultText(result);
        expect(text).toContain(fmt);
        expect(text).toContain(destination);
        expect(text).toContain(`${bytes.length} bytes`);
        expect(text).toContain(sha256Hex(bytes));
        expect(fs.readFileSync(destination).equals(bytes)).toBe(true);
      },
    );

    it.each([
      ['absolute', () => path.join(localStills, 's01.jpg')],
      ['relative to baseDir', () => 'content-studio/solara-launch/stills/s01.jpg'],
    ])('saves into the per-agent content-studio root by %s path', (_label, destinationFor) => {
      const source = writeSource('hero_frame_1001.jpg', JPEG_BYTES);
      const result = saveGeneratedImageFile({ source, destination: destinationFor() }, opts);

      const expectedDest = path.join(localStills, 's01.jpg');
      expect(result.isError).toBeUndefined();
      expect(resultText(result)).toContain(expectedDest);
      expect(resultText(result)).toContain(sha256Hex(JPEG_BYTES));
      expect(fs.readFileSync(expectedDest).equals(JPEG_BYTES)).toBe(true);
    });

    it('saves into /workspace/agent/artifacts when it is a real directory', () => {
      fs.mkdirSync(agentArtifacts);
      const source = writeSource('hero_frame_1002.png', PNG_BYTES);
      const destination = path.join(agentArtifacts, 's01.png');

      const result = saveGeneratedImageFile({ source, destination }, opts);
      expect(result.isError).toBeUndefined();
      expect(fs.readFileSync(destination).equals(PNG_BYTES)).toBe(true);
    });
  });

  describe('source rejections', () => {
    it('rejects missing, empty, or NUL-containing source', () => {
      const dest = path.join(stillsDir, 's01.jpg');
      for (const badSource of [undefined, '', `${convDir}/bad\0_1.jpg`]) {
        const res = saveGeneratedImageFile({ source: badSource, destination: dest }, opts);
        expect(res.isError).toBe(true);
      }
    });

    it('rejects non-brain paths, transcripts, non-matching names, nested subdirs, and traversal', () => {
      const dest = path.join(stillsDir, 's01.jpg');
      const outsideImg = path.join(agentDir, 'stills', 'outside_1.jpg');
      fs.writeFileSync(outsideImg, JPEG_BYTES);

      const transcriptDir = path.join(convDir, '.system_generated', 'logs');
      fs.mkdirSync(transcriptDir, { recursive: true });
      const transcript = path.join(transcriptDir, 'transcript_full.jsonl');
      fs.writeFileSync(transcript, '{"line":1}\n');

      const nonMatching = writeSource('photo.jpg', JPEG_BYTES);

      const nestedDir = path.join(convDir, 'scratch');
      fs.mkdirSync(nestedDir, { recursive: true });
      const nestedImg = path.join(nestedDir, 'red_circle_123.jpg');
      fs.writeFileSync(nestedImg, JPEG_BYTES);

      const realImg = writeSource('red_circle_123.jpg', JPEG_BYTES);
      const traversal = `${convDir}/../${CONV_ID}/red_circle_123.jpg`;
      expect(fs.existsSync(realImg)).toBe(true);

      for (const bad of [outsideImg, transcript, nonMatching, nestedImg, traversal]) {
        const res = saveGeneratedImageFile({ source: bad, destination: dest }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
        expect(fs.existsSync(dest)).toBe(false);
      }
    });

    it('rejects a symlink source, a symlinked conversation dir, a directory, and a FIFO', () => {
      const dest = path.join(stillsDir, 's01.jpg');

      const external = path.join(root, 'secret.jpg');
      fs.writeFileSync(external, JPEG_BYTES);
      const linkedSource = path.join(convDir, 'linked_1.jpg');
      fs.symlinkSync(external, linkedSource);
      expect(saveGeneratedImageFile({ source: linkedSource, destination: dest }, opts).isError).toBe(true);

      const elsewhere = path.join(root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(elsewhere, 'frame_2.jpg'), JPEG_BYTES);
      const linkedConv = '1f3c2a1e-5b6d-4c7e-8f90-a1b2c3d4e5f6';
      fs.symlinkSync(elsewhere, path.join(brainRoot, linkedConv));
      expect(
        saveGeneratedImageFile({ source: path.join(brainRoot, linkedConv, 'frame_2.jpg'), destination: dest }, opts)
          .isError,
      ).toBe(true);

      const dirAsImage = path.join(convDir, 'folder_3.png');
      fs.mkdirSync(dirAsImage);
      expect(
        saveGeneratedImageFile({ source: dirAsImage, destination: path.join(stillsDir, 's01.png') }, opts).isError,
      ).toBe(true);

      const fifoPath = path.join(convDir, 'pipe_4.jpg');
      createFifo(fifoPath);
      const fifoRes = saveGeneratedImageFile({ source: fifoPath, destination: dest }, opts);
      expect(fifoRes.isError).toBe(true);
      expect(resultText(fifoRes)).toContain('Path not allowed for save_generated_image.');
    });

    it('rejects empty and oversized files', () => {
      const dest = path.join(stillsDir, 's01.jpg');
      const empty = writeSource('empty_1.jpg', Buffer.alloc(0));
      const emptyRes = saveGeneratedImageFile({ source: empty, destination: dest }, opts);
      expect(emptyRes.isError).toBe(true);
      expect(resultText(emptyRes)).toContain('File is empty.');

      const big = writeSource('big_2.jpg', Buffer.concat([JPEG_BYTES, Buffer.alloc(64)]));
      const bigRes = saveGeneratedImageFile({ source: big, destination: dest }, { ...opts, maxBytes: 16 });
      expect(bigRes.isError).toBe(true);
      expect(resultText(bigRes)).toContain('File too large');
    });

    it('rejects non-image bytes or mismatched magic bytes vs source extension', () => {
      const nonImage = writeSource('secret_1.jpg', Buffer.from('NOT-AN-IMAGE-SECRET-TOKEN'));
      const nonImgRes = saveGeneratedImageFile(
        { source: nonImage, destination: path.join(stillsDir, 's01.jpg') },
        opts,
      );
      expect(nonImgRes.isError).toBe(true);
      expect(resultText(nonImgRes)).toContain('valid JPEG, PNG, or WebP');

      const fakeWebp = writeSource('fake_2.webp', Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '));
      const fakeWebpRes = saveGeneratedImageFile(
        { source: fakeWebp, destination: path.join(stillsDir, 's01.webp') },
        opts,
      );
      expect(fakeWebpRes.isError).toBe(true);
      expect(resultText(fakeWebpRes)).toContain('valid JPEG, PNG, or WebP');

      const pngAsJpg = writeSource('disguised_3.jpg', PNG_BYTES);
      const pngAsJpgRes = saveGeneratedImageFile(
        { source: pngAsJpg, destination: path.join(stillsDir, 's01.jpg') },
        opts,
      );
      expect(pngAsJpgRes.isError).toBe(true);
      expect(resultText(pngAsJpgRes)).toContain('PNG');
      expect(resultText(pngAsJpgRes)).toContain('.jpg');

      const jpgAsPng = writeSource('disguised_4.png', JPEG_BYTES);
      const jpgAsPngRes = saveGeneratedImageFile(
        { source: jpgAsPng, destination: path.join(stillsDir, 's01.png') },
        opts,
      );
      expect(jpgAsPngRes.isError).toBe(true);
      expect(resultText(jpgAsPngRes)).toContain('JPEG');
      expect(resultText(jpgAsPngRes)).toContain('.png');
    });
  });

  describe('destination rejections and safe-write guarantees', () => {
    it('rejects empty string, NUL bytes, trailing separator, and . / .. basenames', () => {
      const source = writeSource('valid_1.jpg', JPEG_BYTES);
      for (const badDest of [
        '',
        'stills/s01\0.jpg',
        'stills/',
        `${stillsDir}/`,
        '.',
        '..',
        'stills/.',
        'stills/..',
        `${stillsDir}/.`,
        `${stillsDir}/..`,
      ]) {
        const res = saveGeneratedImageFile({ source, destination: badDest }, opts);
        expect(res.isError).toBe(true);
      }
    });

    it('rejects destination extension mismatch and names the real format/extension', () => {
      const jpgSource = writeSource('shot_1.jpg', JPEG_BYTES);
      const jpgToPng = saveGeneratedImageFile(
        { source: jpgSource, destination: path.join(stillsDir, 's01.png') },
        opts,
      );
      expect(jpgToPng.isError).toBe(true);
      expect(resultText(jpgToPng)).toContain('JPEG');
      expect(resultText(jpgToPng)).toContain('.jpg');
      expect(fs.existsSync(path.join(stillsDir, 's01.png'))).toBe(false);

      const pngSource = writeSource('shot_2.png', PNG_BYTES);
      const pngToJpg = saveGeneratedImageFile(
        { source: pngSource, destination: path.join(stillsDir, 's02.jpg') },
        opts,
      );
      expect(pngToJpg.isError).toBe(true);
      expect(resultText(pngToJpg)).toContain('PNG');
      expect(resultText(pngToJpg)).toContain('.png');

      const webpSource = writeSource('shot_3.webp', WEBP_BYTES);
      const webpNoExt = saveGeneratedImageFile({ source: webpSource, destination: path.join(stillsDir, 's03') }, opts);
      expect(webpNoExt.isError).toBe(true);
      expect(resultText(webpNoExt)).toContain('WebP');
      expect(resultText(webpNoExt)).toContain('.webp');
    });

    it('rejects paths outside the artifact roots including root lookalikes', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      for (const bad of [
        '/etc/foo.jpg',
        '/workspace/workgroup-evil/a.jpg',
        '/etc/antigravity/a.jpg',
        '/workspace/workgroup/a.jpg',
        '/workspace/workgroup/shared/a.jpg',
        '/workspace/workgroup/artifacts-evil/a.jpg',
        '/workspace/agent/a.jpg',
        '/workspace/agent/stills/s01.jpg',
        '/workspace/agent/content-studio-evil/a.jpg',
        '/workspace/worktrees/app/a.jpg',
        '/workspace/extra/a.jpg',
        '/tmp/out.jpg',
        'stills/s01.jpg',
        '../workgroup/artifacts/../a.jpg',
      ]) {
        const res = saveGeneratedImageFile({ source, destination: bad }, { brainRoot });
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
      }

      const allowed = resultText(saveGeneratedImageFile({ source, destination: '/tmp/out.jpg' }, { brainRoot }));
      expect(allowed).toContain('/workspace/workgroup/artifacts, /workspace/agent/content-studio, /workspace/agent/artifacts');

      for (const evilDir of [`${wgArtifacts}-evil`, `${localStudio}-evil`, path.join(agentDir, 'stills')]) {
        fs.mkdirSync(evilDir, { recursive: true });
        const destination = path.join(evilDir, 'a.jpg');
        const res = saveGeneratedImageFile({ source, destination }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
        expect(fs.existsSync(destination)).toBe(false);
      }
    });

    it('refuses an artifact root itself as the destination', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const res = saveGeneratedImageFile({ source, destination: wgArtifacts }, { ...opts, allowedRoots: [wgArtifacts] });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
    });

    it.each([
      ['/workspace/agent/infra/terraform/diagram.jpg'],
      ['/workspace/worktrees/app/infra/terraform/diagram.jpg'],
      ['infra/terraform/diagram.jpg'],
    ])('refuses the terraform path %s with the production roots', (destination) => {
      const source = writeSource('diagram_1.jpg', JPEG_BYTES);
      const res = saveGeneratedImageFile({ source, destination }, { brainRoot });
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
    });

    it('refuses an existing terraform directory outside the roots without creating anything', () => {
      const source = writeSource('diagram_1.jpg', JPEG_BYTES);
      const terraformDir = path.join(agentDir, 'infra', 'terraform');
      fs.mkdirSync(terraformDir, { recursive: true });

      for (const destination of [path.join(terraformDir, 'diagram.jpg'), 'infra/terraform/diagram.jpg']) {
        const res = saveGeneratedImageFile({ source, destination }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
      }
      expect(fs.readdirSync(terraformDir)).toEqual([]);
    });

    it('refuses to replace an existing file outside the roots even with overwrite: true', () => {
      const source = writeSource('diagram_1.jpg', JPEG_BYTES);
      const terraformFile = path.join(agentDir, 'infra', 'terraform', 'arch.jpg');
      const otherFile = path.join(agentDir, 'other', 'existing.jpg');
      const original = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x42]);
      for (const file of [terraformFile, otherFile]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, original);
      }

      for (const destination of [terraformFile, 'infra/terraform/arch.jpg', otherFile, 'other/existing.jpg']) {
        const res = saveGeneratedImageFile({ source, destination, overwrite: true }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
      }
      expect(fs.readFileSync(terraformFile).equals(original)).toBe(true);
      expect(fs.readFileSync(otherFile).equals(original)).toBe(true);
      expect(fs.readdirSync(path.dirname(terraformFile))).toEqual(['arch.jpg']);
    });

    it('rejects workgroup memory and /etc/antigravity paths as outside the roots', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);

      for (const destination of ['/workspace/workgroup/memory/a.jpg', '/etc/antigravity/a.jpg']) {
        const res = saveGeneratedImageFile({ source, destination }, { brainRoot });
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
      }

      const localMemoryRes = saveGeneratedImageFile({ source, destination: path.join(memoryDir, 'a.jpg') }, opts);
      expect(localMemoryRes.isError).toBe(true);
      expect(resultText(localMemoryRes)).toContain('Path not allowed for save_generated_image.');
      expect(fs.existsSync(path.join(memoryDir, 'a.jpg'))).toBe(false);
    });

    it.each(['.agents', '.agent', '_agents', '_agent', '.gemini', '.git', 'terraform'])(
      'rejects protected segment %s inside an artifact root',
      (segment) => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        const dir = path.join(localStudio, segment);
        fs.mkdirSync(dir, { recursive: true });

        const directRes = saveGeneratedImageFile({ source, destination: `content-studio/${segment}/a.jpg` }, opts);
        expect(directRes.isError).toBe(true);
        expect(resultText(directRes)).toContain(`protected segment "${segment}"`);
        expect(fs.existsSync(path.join(dir, 'a.jpg'))).toBe(false);

        const nestedDir = path.join(stillsDir, segment);
        fs.mkdirSync(nestedDir, { recursive: true });
        const nestedRes = saveGeneratedImageFile({ source, destination: path.join(nestedDir, 'a.jpg') }, opts);
        expect(nestedRes.isError).toBe(true);
        expect(resultText(nestedRes)).toContain(`protected segment "${segment}"`);
        expect(fs.existsSync(path.join(nestedDir, 'a.jpg'))).toBe(false);
      },
    );

    describe('protected customization alias targets', () => {
      it.each(['.agents', '.agent', '_agents', '_agent'])(
        'refuses the real target of %s outside the roots without creating anything',
        (alias) => {
          const source = writeSource('shot_1.jpg', JPEG_BYTES);
          const ordinaryDir = path.join(agentDir, 'ordinary-dir');
          fs.mkdirSync(ordinaryDir);
          fs.symlinkSync(ordinaryDir, path.join(agentDir, alias));

          const res = saveGeneratedImageFile({ source, destination: path.join(ordinaryDir, 'out.jpg') }, opts);
          expect(res.isError).toBe(true);
          expect(resultText(res)).toContain('Path not allowed for save_generated_image.');
          expect(fs.readdirSync(ordinaryDir)).toEqual([]);
        },
      );

      it.each(['.agents', '.agent', '_agents', '_agent'])(
        'refuses the real target of %s inside an artifact root, reached without the link',
        (alias) => {
          const source = writeSource('shot_1.jpg', JPEG_BYTES);
          const aliasedDir = path.join(wgArtifacts, 'content-studio', 'aliased-dir');
          fs.mkdirSync(path.join(aliasedDir, 'sub'), { recursive: true });
          const existing = path.join(aliasedDir, 'existing.jpg');
          const original = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x07]);
          fs.writeFileSync(existing, original);
          const aliasPath = path.join(agentDir, alias);
          fs.symlinkSync(aliasedDir, aliasPath);

          for (const [destination, overwrite] of [
            [path.join(aliasedDir, 'out.jpg'), false],
            [path.join(aliasedDir, 'sub', 'out.jpg'), false],
            [existing, true],
          ] as const) {
            const res = saveGeneratedImageFile({ source, destination, overwrite }, opts);
            expect(res.isError).toBe(true);
            expect(resultText(res)).toContain(`Refusing to write inside protected alias target ${aliasedDir}`);
          }
          expect(fs.readdirSync(aliasedDir).sort()).toEqual(['existing.jpg', 'sub']);
          expect(fs.readdirSync(path.join(aliasedDir, 'sub'))).toEqual([]);
          expect(fs.readFileSync(existing).equals(original)).toBe(true);

          fs.unlinkSync(aliasPath);
          const control = saveGeneratedImageFile({ source, destination: path.join(aliasedDir, 'out.jpg') }, opts);
          expect(control.isError).toBeUndefined();
          expect(fs.readFileSync(path.join(aliasedDir, 'out.jpg')).equals(JPEG_BYTES)).toBe(true);
        },
      );

      it.each([
        ['the workgroup root', () => workgroupDir],
        ['an artifact root', () => wgArtifacts],
      ])('refuses the target of an alias anchored at %s', (_label, anchorFor) => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        fs.symlinkSync(stillsDir, path.join(anchorFor(), '.agent'));

        const res = saveGeneratedImageFile({ source, destination: path.join(stillsDir, 's01.jpg') }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain(`Refusing to write inside protected alias target ${stillsDir}`);
        expect(fs.existsSync(path.join(stillsDir, 's01.jpg'))).toBe(false);
      });

      it('fails closed while an alias dangles', () => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        fs.symlinkSync(path.join(agentDir, 'missing-dir'), path.join(agentDir, '_agent'));

        const res = saveGeneratedImageFile({ source, destination: path.join(stillsDir, 's01.jpg') }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('cannot be resolved');
        expect(fs.existsSync(path.join(stillsDir, 's01.jpg'))).toBe(false);
      });
    });

    describe('artifact root verification', () => {
      it('refuses a symlinked /workspace/agent/artifacts and names the canonical path', () => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        fs.symlinkSync(wgArtifacts, agentArtifacts);
        const canonical = path.join(stillsDir, 's01.jpg');

        for (const destination of [
          path.join(agentArtifacts, 'content-studio', 'solara-launch', 'stills', 's01.jpg'),
          'artifacts/content-studio/solara-launch/stills/s01.jpg',
        ]) {
          const res = saveGeneratedImageFile({ source, destination }, opts);
          expect(res.isError).toBe(true);
          expect(resultText(res)).toContain(`Destination root must not be a symlink: ${agentArtifacts}`);
          expect(resultText(res)).toContain(`Pass the canonical path ${canonical} instead.`);
        }
        expect(fs.existsSync(canonical)).toBe(false);

        const res = saveGeneratedImageFile({ source, destination: canonical }, opts);
        expect(res.isError).toBeUndefined();
        expect(fs.readFileSync(canonical).equals(JPEG_BYTES)).toBe(true);
      });

      it('gives no canonical hint when a symlinked root points outside every root', () => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        const elsewhere = path.join(root, 'elsewhere-artifacts');
        fs.mkdirSync(elsewhere);
        fs.symlinkSync(elsewhere, agentArtifacts);

        const res = saveGeneratedImageFile({ source, destination: path.join(agentArtifacts, 's01.jpg') }, opts);
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('must not be a symlink');
        expect(resultText(res)).not.toContain('canonical path');
        expect(fs.readdirSync(elsewhere)).toEqual([]);
      });

      it('refuses a root reached through a symlinked ancestor', () => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        const realAgent = path.join(root, 'real-agent');
        fs.mkdirSync(path.join(realAgent, 'content-studio'), { recursive: true });
        const linkedAgent = path.join(root, 'linked-agent');
        fs.symlinkSync(realAgent, linkedAgent);
        const linkedStudio = path.join(linkedAgent, 'content-studio');

        const res = saveGeneratedImageFile(
          { source, destination: path.join(linkedStudio, 's01.jpg') },
          { ...opts, allowedRoots: [linkedStudio] },
        );
        expect(res.isError).toBe(true);
        expect(resultText(res)).toContain('no symlinked ancestor');
        expect(fs.readdirSync(path.join(realAgent, 'content-studio'))).toEqual([]);
      });

      it('refuses a missing root and a root that is a regular file', () => {
        const source = writeSource('shot_1.jpg', JPEG_BYTES);
        const missingRes = saveGeneratedImageFile({ source, destination: path.join(agentArtifacts, 's01.jpg') }, opts);
        expect(missingRes.isError).toBe(true);
        expect(resultText(missingRes)).toContain(`Destination root does not exist: ${agentArtifacts}`);
        expect(fs.existsSync(agentArtifacts)).toBe(false);

        fs.writeFileSync(agentArtifacts, 'not a directory');
        const fileRes = saveGeneratedImageFile({ source, destination: path.join(agentArtifacts, 's01.jpg') }, opts);
        expect(fileRes.isError).toBe(true);
        expect(resultText(fileRes)).toContain(`Destination root is not a directory: ${agentArtifacts}`);
        expect(fs.readFileSync(agentArtifacts, 'utf8')).toBe('not a directory');
      });
    });

    it('rejects a symlinked parent directory without creating or writing anything', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const outsideTarget = path.join(root, 'outside-dir');
      fs.mkdirSync(outsideTarget);
      const symlinkParent = path.join(wgArtifacts, 'content-studio', 'linked-stills');
      fs.symlinkSync(outsideTarget, symlinkParent);

      const res = saveGeneratedImageFile({ source, destination: path.join(symlinkParent, 's01.jpg') }, opts);
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('symlink');
      expect(fs.existsSync(path.join(outsideTarget, 's01.jpg'))).toBe(false);

      // Symlink to another allowed dir is also refused (no symlink traversal on destination)
      const internalLink = path.join(localStudio, 'internal-link');
      fs.symlinkSync(stillsDir, internalLink);
      const internalRes = saveGeneratedImageFile({ source, destination: path.join(internalLink, 's01.jpg') }, opts);
      expect(internalRes.isError).toBe(true);
      expect(resultText(internalRes)).toContain('symlink');
      expect(fs.existsSync(path.join(stillsDir, 's01.jpg'))).toBe(false);
    });

    it('rejects a missing parent directory without creating it', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const missingDir = path.join(stillsDir, 'nonexistent');
      const res = saveGeneratedImageFile({ source, destination: path.join(missingDir, 's01.jpg') }, opts);
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('does not exist');
      expect(fs.existsSync(missingDir)).toBe(false);
    });

    it('refuses a symlink at destination for both overwrite: false and overwrite: true', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const victim = path.join(root, 'victim.jpg');
      const victimOriginal = Buffer.from('original-victim-contents');
      fs.writeFileSync(victim, victimOriginal);

      const linkDest = path.join(stillsDir, 's01.jpg');
      fs.symlinkSync(victim, linkDest);

      const noOverwrite = saveGeneratedImageFile({ source, destination: linkDest, overwrite: false }, opts);
      expect(noOverwrite.isError).toBe(true);
      expect(resultText(noOverwrite)).toContain('symlink');
      expect(fs.readFileSync(victim).equals(victimOriginal)).toBe(true);

      const withOverwrite = saveGeneratedImageFile({ source, destination: linkDest, overwrite: true }, opts);
      expect(withOverwrite.isError).toBe(true);
      expect(resultText(withOverwrite)).toContain('symlink');
      expect(fs.readFileSync(victim).equals(victimOriginal)).toBe(true);

      // Dangling symlink also refused in both modes
      const danglingDest = path.join(stillsDir, 'dangling.jpg');
      fs.symlinkSync(path.join(root, 'does-not-exist.jpg'), danglingDest);
      expect(saveGeneratedImageFile({ source, destination: danglingDest, overwrite: false }, opts).isError).toBe(true);
      expect(saveGeneratedImageFile({ source, destination: danglingDest, overwrite: true }, opts).isError).toBe(true);
      expect(fs.existsSync(path.join(root, 'does-not-exist.jpg'))).toBe(false);
    });

    it('refuses a directory or FIFO at destination even when overwrite: true', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);

      const dirDest = path.join(stillsDir, 'dir_target.jpg');
      fs.mkdirSync(dirDest);
      const dirRes = saveGeneratedImageFile({ source, destination: dirDest, overwrite: true }, opts);
      expect(dirRes.isError).toBe(true);
      expect(resultText(dirRes)).toContain('non-regular file');
      expect(fs.lstatSync(dirDest).isDirectory()).toBe(true);

      const fifoDest = path.join(stillsDir, 'fifo_target.jpg');
      createFifo(fifoDest);
      const fifoRes = saveGeneratedImageFile({ source, destination: fifoDest, overwrite: true }, opts);
      expect(fifoRes.isError).toBe(true);
      expect(resultText(fifoRes)).toContain('non-regular file');
      expect(fs.lstatSync(fifoDest).isFIFO()).toBe(true);
    });

    it('refuses existing regular file when overwrite is false/default and replaces atomically when overwrite is true', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const dest = path.join(stillsDir, 's01.jpg');
      const oldBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x99]);
      fs.writeFileSync(dest, oldBytes);

      const defaultRes = saveGeneratedImageFile({ source, destination: dest }, opts);
      expect(defaultRes.isError).toBe(true);
      expect(resultText(defaultRes)).toContain('already exists');
      expect(resultText(defaultRes)).toContain('overwrite: true');
      expect(fs.readFileSync(dest).equals(oldBytes)).toBe(true);

      const overwriteRes = saveGeneratedImageFile({ source, destination: dest, overwrite: true }, opts);
      expect(overwriteRes.isError).toBeUndefined();
      expect(fs.readFileSync(dest).equals(JPEG_BYTES)).toBe(true);
      expect(resultText(overwriteRes)).toContain(sha256Hex(JPEG_BYTES));
      expect(fs.readdirSync(stillsDir)).toEqual(['s01.jpg']);
    });

    it('re-checks target right before atomic rename and cleans up temp file if swapped to a symlink', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const dest = path.join(stillsDir, 's01.jpg');
      fs.writeFileSync(dest, Buffer.from([0xff, 0xd8, 0xff, 0x00]));
      const victim = path.join(root, 'race-victim.jpg');
      fs.writeFileSync(victim, 'untouched');

      const res = saveGeneratedImageFile(
        { source, destination: dest, overwrite: true },
        {
          ...opts,
          beforeRename: () => {
            fs.unlinkSync(dest);
            fs.symlinkSync(victim, dest);
          },
        },
      );
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('symlink');
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
      expectNoLeakedStaging(stillsDir, ['s01.jpg']);
    });

    it('refuses overwriting reserved delivery-* or ship-* staged filenames even with overwrite: true', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const staged = path.join(stillsDir, 'delivery-0123456789abcdef.jpg');
      const reviewedBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x42]);
      fs.writeFileSync(staged, reviewedBytes, { mode: 0o444 });

      const res = saveGeneratedImageFile({ source, destination: staged, overwrite: true }, opts);
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('reserved delivery/ledger');
      expect(fs.readFileSync(staged).equals(reviewedBytes)).toBe(true);

      const shipRes = saveGeneratedImageFile(
        { source, destination: path.join(stillsDir, 'ship-0123456789abcdef.jpg') },
        opts,
      );
      expect(shipRes.isError).toBe(true);
      expect(resultText(shipRes)).toContain('reserved delivery/ledger');
    });

    it('refuses paths reserved by an in-flight generate_still.py call in stills/spend_log.jsonl and allows them once finalized', () => {
      const source = writeSource('shot_1.jpg', JPEG_BYTES);
      const projectDir = path.dirname(stillsDir);
      fs.writeFileSync(path.join(projectDir, 'manifest.json'), JSON.stringify({ slug: 'solara-launch' }));
      const rawDir = path.join(stillsDir, 'raw');
      fs.mkdirSync(rawDir, { recursive: true });
      const spendLog = path.join(stillsDir, 'spend_log.jsonl');
      fs.writeFileSync(
        spendLog,
        `${JSON.stringify({ reservation_id: 'res-1', status: 'reserved', out_path: 'stills/raw/01.jpg' })}\n`,
      );

      const exactRes = saveGeneratedImageFile({ source, destination: path.join(rawDir, '01.jpg') }, opts);
      expect(exactRes.isError).toBe(true);
      expect(resultText(exactRes)).toContain('in-flight reserved generation');
      expect(fs.existsSync(path.join(rawDir, '01.jpg'))).toBe(false);

      const owRes = saveGeneratedImageFile({ source, destination: path.join(rawDir, '01.jpg'), overwrite: true }, opts);
      expect(owRes.isError).toBe(true);
      expect(resultText(owRes)).toContain('in-flight reserved generation');

      fs.writeFileSync(spendLog, '{not-json\n');
      const badLogRes = saveGeneratedImageFile({ source, destination: path.join(rawDir, '02.jpg') }, opts);
      expect(badLogRes.isError).toBe(true);
      expect(resultText(badLogRes)).toContain('invalid JSON');

      fs.writeFileSync(
        path.join(projectDir, 'manifest.json'),
        JSON.stringify({ slug: 'solara-launch', stills_spend_count: 2 }),
      );
      fs.writeFileSync(
        spendLog,
        `${JSON.stringify({ reservation_id: 'res-1', status: 'committed', out_path: 'stills/raw/01.jpg' })}\n`,
      );
      const truncRes = saveGeneratedImageFile({ source, destination: path.join(rawDir, '01.jpg') }, opts);
      expect(truncRes.isError).toBe(true);
      expect(resultText(truncRes)).toContain('fewer than manifest.json stills_spend_count');

      fs.writeFileSync(
        path.join(projectDir, 'manifest.json'),
        JSON.stringify({ slug: 'solara-launch', stills_spend_count: 1 }),
      );
      const okRes = saveGeneratedImageFile({ source, destination: path.join(rawDir, '01.jpg') }, opts);
      expect(okRes.isError).toBeUndefined();
      expect(fs.readFileSync(path.join(rawDir, '01.jpg')).equals(JPEG_BYTES)).toBe(true);

      const fdsBefore = fs.readdirSync('/proc/self/fd').length;
      for (let i = 0; i < 32; i++) {
        const miss = saveGeneratedImageFile(
          { source, destination: path.join(rawDir, `no-such-parent-${i}`, '01.jpg') },
          opts,
        );
        expect(miss.isError).toBe(true);
        expect(resultText(miss)).toContain('does not exist');
      }
      const fdsAfter = fs.readdirSync('/proc/self/fd').length;
      expect(fdsAfter).toBeLessThanOrEqual(fdsBefore + 2);
    });

    it('enforces mutual exclusion via flock, re-verifies pinned parent confinement, and refuses concurrent reservations', async () => {
      const source = writeSource('shot_99.jpg', JPEG_BYTES);
      const projectDir = path.dirname(stillsDir);
      fs.writeFileSync(path.join(projectDir, 'manifest.json'), JSON.stringify({ slug: 'solara-launch' }));
      const rawDir = path.join(stillsDir, 'raw');
      fs.mkdirSync(rawDir, { recursive: true });
      const spendLog = path.join(stillsDir, 'spend_log.jsonl');
      const targetOverwrite = path.join(rawDir, 'race_ow.jpg');
      const existingBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x11]);
      fs.writeFileSync(targetOverwrite, existingBytes);

      const owRace = saveGeneratedImageFile(
        { source, destination: targetOverwrite, overwrite: true },
        {
          ...opts,
          beforeRename: () => {
            fs.writeFileSync(
              spendLog,
              `${JSON.stringify({ reservation_id: 'res-ow', status: 'reserved', out_path: 'stills/raw/race_ow.jpg' })}\n`,
            );
          },
        },
      );
      expect(owRace.isError).toBe(true);
      expect(resultText(owRace)).toContain('in-flight reserved generation');
      expect(fs.readFileSync(targetOverwrite).equals(existingBytes)).toBe(true);

      fs.unlinkSync(spendLog);
      const swapDir = path.join(stillsDir, 'swap_parent');
      fs.mkdirSync(swapDir, { recursive: true });
      const swapTarget = path.join(swapDir, 'swap.jpg');
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'save-gen-swap-out-'));
      try {
        const swapRes = saveGeneratedImageFile(
          { source, destination: swapTarget, overwrite: true },
          {
            ...opts,
            beforeRename: () => {
              fs.renameSync(swapDir, `${swapDir}.moved`);
              fs.symlinkSync(outsideDir, swapDir);
            },
          },
        );
        expect(swapRes.isError).toBe(true);
        expect(resultText(swapRes)).toMatch(/moved concurrently|symlink/);
        expect(fs.existsSync(path.join(outsideDir, 'swap.jpg'))).toBe(false);

        const relocDir = path.join(stillsDir, 'reloc_parent');
        fs.mkdirSync(relocDir, { recursive: true });
        const relocTarget = path.join(relocDir, 'reloc.jpg');
        const relocatedOutside = path.join(outsideDir, 'relocated');
        const relocRes = saveGeneratedImageFile(
          { source, destination: relocTarget, overwrite: true },
          {
            ...opts,
            beforeRename: () => {
              fs.renameSync(relocDir, relocatedOutside);
            },
          },
        );
        expect(relocRes.isError).toBe(true);
        expect(resultText(relocRes)).toMatch(/moved concurrently|does not exist/);
        expect(fs.existsSync(path.join(relocatedOutside, 'reloc.jpg'))).toBe(false);
        expectNoLeakedStaging(relocatedOutside, []);
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }

      const badMarkerDir = path.join(opts.allowedRoots![0], 'malformed-marker-proj');
      fs.mkdirSync(path.join(badMarkerDir, 'manifest.json'), { recursive: true });
      try {
        const badMarkerRes = saveGeneratedImageFile(
          { source, destination: path.join(badMarkerDir, 'shot.jpg') },
          opts,
        );
        expect(badMarkerRes.isError).toBe(true);
        expect(resultText(badMarkerRes)).toContain('not a regular file');
        expect(fs.existsSync(path.join(badMarkerDir, 'shot.jpg'))).toBe(false);
      } finally {
        fs.rmSync(badMarkerDir, { recursive: true, force: true });
      }

      const manifestPath = path.join(projectDir, 'manifest.json');
      const unreadableTarget = path.join(rawDir, 'unreadable_manifest.jpg');
      fs.chmodSync(manifestPath, 0o000);
      try {
        const permRes = saveGeneratedImageFile({ source, destination: unreadableTarget }, opts);
        expect(permRes.isError).toBe(true);
        expect(resultText(permRes)).toContain('cannot be inspected');
        expect(fs.existsSync(unreadableTarget)).toBe(false);
      } finally {
        fs.chmodSync(manifestPath, 0o644);
      }

      const fifoTarget = path.join(rawDir, 'fifo_check.jpg');
      createFifo(spendLog);
      try {
        const fifoRes = saveGeneratedImageFile({ source, destination: fifoTarget }, opts);
        expect(fifoRes.isError).toBe(true);
        expect(resultText(fifoRes)).toContain('not a regular file');
        expect(fs.existsSync(fifoTarget)).toBe(false);
      } finally {
        if (fs.existsSync(spendLog)) fs.unlinkSync(spendLog);
      }

      const targetExcl = path.join(rawDir, 'race_excl.jpg');
      const readyFile = path.join(projectDir, '.lock-ready');
      const enteringFile = path.join(projectDir, '.lock-entering');
      const pyScript = [
        'import fcntl, json, os, sys, time',
        'proj, log_p, ready_p, enter_p, target_p, bun_pid = sys.argv[1:7]',
        'fd = os.open(proj, os.O_RDONLY | os.O_DIRECTORY)',
        'proj_ino = os.fstat(fd).st_ino',
        'fcntl.flock(fd, fcntl.LOCK_EX)',
        'open(ready_p, "w").write("1")',
        'deadline = time.monotonic() + 5.0',
        'while not os.path.exists(enter_p) and time.monotonic() < deadline:',
        '    time.sleep(0.005)',
        'if not os.path.exists(enter_p):',
        '    sys.exit(43)',
        'if sys.platform == "linux" and os.path.exists("/proc/locks"):',
        '    blocked = False',
        '    while time.monotonic() < deadline:',
        '        if os.path.exists(target_p):',
        '            sys.exit(42)',
        '        with open("/proc/locks") as lf:',
        '            for line in lf:',
        '                if "-> FLOCK" in line and f" {bun_pid} " in line and f":{proj_ino} " in line:',
        '                    blocked = True',
        '                    break',
        '        if blocked:',
        '            break',
        '        time.sleep(0.005)',
        '    if not blocked:',
        '        sys.exit(44)',
        'else:',
        '    time.sleep(0.05)',
        'if os.path.exists(target_p):',
        '    sys.exit(42)',
        'open(log_p, "w").write(json.dumps({"reservation_id": "res-lock", "status": "reserved", "out_path": "stills/raw/race_excl.jpg"}) + "\\n")',
        'fcntl.flock(fd, fcntl.LOCK_UN)',
        'os.close(fd)',
      ].join('\n');
      const child = Bun.spawn(
        ['python3', '-I', '-c', pyScript, projectDir, spendLog, readyFile, enteringFile, targetExcl, String(process.pid)],
        { stdout: 'ignore', stderr: 'pipe' },
      );
      const waitDeadline = Date.now() + 5000;
      while (!fs.existsSync(readyFile) && Date.now() < waitDeadline) {
        await Bun.sleep(10);
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      const exclRace = saveGeneratedImageFile(
        { source, destination: targetExcl },
        {
          ...opts,
          beforeProjectLock: () => {
            fs.writeFileSync(enteringFile, '1');
          },
        },
      );
      const exitCode = await child.exited;
      expect(exitCode).toBe(0);
      expect(exclRace.isError).toBe(true);
      expect(resultText(exclRace)).toContain('in-flight reserved generation');
      expect(fs.existsSync(targetExcl)).toBe(false);
    });
  });

  describe('fail-closed refusals', () => {
    const runsAsRoot = process.getuid?.() === 0;
    let projectDir: string;
    let rawDir: string;
    let manifestPath: string;
    let spendLog: string;
    let source: string;

    beforeEach(() => {
      projectDir = path.dirname(stillsDir);
      rawDir = path.join(stillsDir, 'raw');
      manifestPath = path.join(projectDir, 'manifest.json');
      spendLog = path.join(stillsDir, 'spend_log.jsonl');
      fs.mkdirSync(rawDir, { recursive: true });
      fs.writeFileSync(manifestPath, JSON.stringify({ slug: 'solara-launch' }));
      source = writeSource('shot_7.jpg', JPEG_BYTES);
    });

    function expectRefused(res: ReturnType<typeof saveGeneratedImageFile>, fragment: string, ...unwritten: string[]): void {
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain(fragment);
      for (const p of unwritten) expect(fs.existsSync(p)).toBe(false);
    }

    it.each([
      ['an array', '[]', 'is not a JSON object'],
      ['null', 'null', 'is not a JSON object'],
      ['truncated JSON', '{"slug": "solara', 'cannot be parsed'],
      ['a negative stills_spend_count', JSON.stringify({ stills_spend_count: -1 }), 'invalid stills_spend_count'],
      ['a fractional stills_spend_count', JSON.stringify({ stills_spend_count: 1.5 }), 'invalid stills_spend_count'],
      ['a string stills_spend_count', JSON.stringify({ stills_spend_count: '2' }), 'invalid stills_spend_count'],
    ])('refuses to write into a project whose manifest.json is %s', (_label, manifest, fragment) => {
      fs.writeFileSync(manifestPath, manifest);
      const target = path.join(rawDir, '01.jpg');
      expectRefused(saveGeneratedImageFile({ source, destination: target }, opts), fragment, target);
    });

    it.each([
      ['a bare number', '42', 'non-object entry'],
      ['an array', '[1]', 'non-object entry'],
      ['an absolute reserved out_path', JSON.stringify({ status: 'reserved', out_path: '/etc/01.jpg' }), 'unreadable reserved out_path'],
      ['a traversing reserved out_path', JSON.stringify({ status: 'reserved', out_path: 'stills/../01.jpg' }), 'unreadable reserved out_path'],
      ['a reserved entry with no out_path', JSON.stringify({ status: 'reserved' }), 'unreadable reserved out_path'],
    ])('refuses while the spend ledger holds %s, whatever path it names', (_label, line, fragment) => {
      fs.writeFileSync(spendLog, `${line}\n`);
      const target = path.join(rawDir, '02.jpg');
      expectRefused(saveGeneratedImageFile({ source, destination: target }, opts), fragment, target);
    });

    it('refuses while the spend ledger is missing but manifest.json records spend entries', () => {
      fs.writeFileSync(manifestPath, JSON.stringify({ slug: 'solara-launch', stills_spend_count: 2 }));
      const target = path.join(rawDir, '03.jpg');
      expectRefused(
        saveGeneratedImageFile({ source, destination: target }, opts),
        'is missing despite 2 recorded spend entries',
        target,
      );
    });

    it('refuses a spend ledger that is a symlink, even to a clean ledger', () => {
      const clean = path.join(projectDir, 'clean-ledger.jsonl');
      fs.writeFileSync(clean, `${JSON.stringify({ status: 'committed', out_path: 'stills/raw/00.jpg' })}\n`);
      fs.symlinkSync(clean, spendLog);
      const target = path.join(rawDir, '04.jpg');
      expectRefused(
        saveGeneratedImageFile({ source, destination: target }, opts),
        `${spendLog} is not a regular file`,
        target,
      );
    });

    it.skipIf(runsAsRoot)('refuses while the spend ledger cannot be read', () => {
      fs.writeFileSync(spendLog, `${JSON.stringify({ status: 'committed', out_path: 'stills/raw/00.jpg' })}\n`);
      const mode = fs.statSync(spendLog).mode & 0o7777;
      const target = path.join(rawDir, '05.jpg');
      fs.chmodSync(spendLog, 0o000);
      try {
        expectRefused(
          saveGeneratedImageFile({ source, destination: target }, opts),
          `Could not read ${spendLog} to verify active still reservations (errno ${os.constants.errno.EACCES})`,
          target,
        );
      } finally {
        fs.chmodSync(spendLog, mode);
      }
    });

    it('refuses to write into a project whose stills directory is a symlink', () => {
      const project = path.join(wgArtifacts, 'content-studio', 'aurora-teaser');
      fs.mkdirSync(path.join(project, 'shots'), { recursive: true });
      fs.mkdirSync(path.join(project, 'real-stills'));
      fs.writeFileSync(path.join(project, 'manifest.json'), JSON.stringify({ slug: 'aurora-teaser' }));
      fs.symlinkSync('real-stills', path.join(project, 'stills'));
      const target = path.join(project, 'shots', 'a.jpg');
      expectRefused(
        saveGeneratedImageFile({ source, destination: target }, opts),
        `studio project marker ${path.join(project, 'stills')}`,
        target,
      );
    });

    it('enforces a reservation in the ledger of a studio project at the allowed root itself', () => {
      fs.writeFileSync(path.join(wgArtifacts, 'manifest.json'), JSON.stringify({ slug: 'root-project' }));
      fs.mkdirSync(path.join(wgArtifacts, 'stills'));
      fs.writeFileSync(
        path.join(wgArtifacts, 'stills', 'spend_log.jsonl'),
        `${JSON.stringify({ status: 'reserved', out_path: 'stills/06.jpg' })}\n`,
      );
      const target = path.join(wgArtifacts, 'stills', '06.jpg');
      expectRefused(
        saveGeneratedImageFile({ source, destination: target }, opts),
        'in-flight reserved generation path "stills/06.jpg"',
        target,
      );
    });

    it.skipIf(runsAsRoot)('refuses to write into a project whose stills directory cannot be inspected', () => {
      const shots = path.join(projectDir, 'shots');
      fs.mkdirSync(shots);
      const mode = fs.statSync(stillsDir).mode & 0o7777;
      fs.chmodSync(stillsDir, 0o000);
      try {
        expectRefused(
          saveGeneratedImageFile({ source, destination: path.join(shots, 'a.jpg') }, opts),
          `studio project marker ${stillsDir} cannot be inspected (errno ${os.constants.errno.EACCES})`,
          path.join(shots, 'a.jpg'),
        );
      } finally {
        fs.chmodSync(stillsDir, mode);
      }
    });

    it('leaves the existing file and no staged copy when an overwrite fails after staging', () => {
      const target = path.join(rawDir, '14.jpg');
      const existing = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x14]);
      fs.writeFileSync(target, existing);
      const res = saveGeneratedImageFile(
        { source, destination: target, overwrite: true },
        {
          ...opts,
          beforeRename: () => {
            throw new Error('disk went away');
          },
        },
      );
      expectRefused(res, 'Failed to overwrite destination file: disk went away');
      expect(fs.readFileSync(target).equals(existing)).toBe(true);
      expectNoLeakedStaging(rawDir, ['14.jpg']);
    });

    it('refuses a destination whose parent path runs through a regular file', () => {
      const notes = path.join(projectDir, 'notes');
      fs.writeFileSync(notes, 'not a directory');
      expectRefused(
        saveGeneratedImageFile({ source, destination: path.join(notes, 'a.jpg') }, opts),
        `Destination parent path is not a directory: ${notes}`,
      );
      expect(fs.readFileSync(notes, 'utf8')).toBe('not a directory');
    });

    it.skipIf(runsAsRoot)('refuses a destination below a directory it cannot open', () => {
      const sealed = path.join(stillsDir, 'sealed');
      fs.mkdirSync(sealed);
      const mode = fs.statSync(sealed).mode & 0o7777;
      fs.chmodSync(sealed, 0o000);
      try {
        expectRefused(
          saveGeneratedImageFile({ source, destination: path.join(sealed, 'a.jpg') }, opts),
          `Destination parent directory cannot be opened: ${sealed} (errno ${os.constants.errno.EACCES})`,
        );
      } finally {
        fs.chmodSync(sealed, mode);
      }
      expect(fs.readdirSync(sealed)).toEqual([]);
    });

    it('refuses when the project directory is replaced while it waits for the project lock', () => {
      const moved = `${projectDir}.old`;
      const target = path.join(rawDir, '07.jpg');
      const res = saveGeneratedImageFile(
        { source, destination: target },
        {
          ...opts,
          beforeProjectLock: () => {
            fs.renameSync(projectDir, moved);
            fs.mkdirSync(rawDir, { recursive: true });
          },
        },
      );
      expectRefused(
        res,
        `Studio project directory was replaced while waiting for project lock: ${projectDir}`,
        target,
        path.join(moved, 'stills', 'raw', '07.jpg'),
      );
    });

    it.skipIf(runsAsRoot)('refuses when manifest.json becomes unreadable while it waits for the project lock', () => {
      const target = path.join(rawDir, '08.jpg');
      const mode = fs.statSync(manifestPath).mode & 0o7777;
      try {
        const res = saveGeneratedImageFile(
          { source, destination: target },
          { ...opts, beforeProjectLock: () => fs.chmodSync(manifestPath, 0o000) },
        );
        expectRefused(res, `Refusing to write while ${manifestPath} cannot be read.`, target);
      } finally {
        fs.chmodSync(manifestPath, mode);
      }
    });

    it('refuses when the stills directory disappears while it waits for the project lock', () => {
      const shots = path.join(projectDir, 'shots');
      fs.mkdirSync(shots);
      const target = path.join(shots, '09.jpg');
      const res = saveGeneratedImageFile(
        { source, destination: target },
        { ...opts, beforeProjectLock: () => fs.renameSync(stillsDir, `${stillsDir}.gone`) },
      );
      expectRefused(
        res,
        `Refusing to write while ${stillsDir} cannot be opened (errno ${os.constants.errno.ENOENT}).`,
        target,
      );
    });

    it('refuses an overwrite when a directory on the way to the target becomes a studio project mid-write', () => {
      const shots = path.join(projectDir, 'shots');
      fs.mkdirSync(path.join(shots, 'day1'), { recursive: true });
      const target = path.join(shots, 'day1', '10.jpg');
      const existing = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x10]);
      fs.writeFileSync(target, existing);
      const res = saveGeneratedImageFile(
        { source, destination: target, overwrite: true },
        {
          ...opts,
          beforeRename: () => {
            fs.writeFileSync(path.join(shots, 'manifest.json'), JSON.stringify({ slug: 'shots' }));
            fs.mkdirSync(path.join(shots, 'stills'));
          },
        },
      );
      expectRefused(res, 'Studio project hierarchy or inode changed concurrently');
      expect(fs.readFileSync(target).equals(existing)).toBe(true);
      expectNoLeakedStaging(path.join(shots, 'day1'), ['10.jpg']);
    });

    it('refuses an overwrite when the destination directory is replaced mid-write', () => {
      const shots = path.join(projectDir, 'shots');
      fs.mkdirSync(shots);
      const target = path.join(shots, '11.jpg');
      const existing = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x11]);
      fs.writeFileSync(target, existing);
      const res = saveGeneratedImageFile(
        { source, destination: target, overwrite: true },
        {
          ...opts,
          beforeRename: () => {
            fs.renameSync(shots, `${shots}.old`);
            fs.mkdirSync(shots);
          },
        },
      );
      expectRefused(res, `Destination parent directory was replaced concurrently: ${shots}`, target);
      expect(fs.readFileSync(path.join(`${shots}.old`, '11.jpg')).equals(existing)).toBe(true);
      expectNoLeakedStaging(`${shots}.old`, ['11.jpg']);
    });

    it.each([
      ['the string "true"', 'true'],
      ['the number 1', 1],
    ])('refuses overwrite given as %s without writing anything', (_label, overwrite) => {
      const target = path.join(rawDir, '12.jpg');
      expectRefused(
        saveGeneratedImageFile({ source, destination: target, overwrite }, opts),
        'overwrite must be a boolean.',
        target,
      );
    });

    it('refuses to create over an existing directory when overwrite is false', () => {
      const target = path.join(rawDir, '13.jpg');
      fs.mkdirSync(target);
      expectRefused(
        saveGeneratedImageFile({ source, destination: target }, opts),
        `Destination exists and is not a regular file: ${target}`,
      );
      expect(fs.statSync(target).isDirectory()).toBe(true);
      expect(fs.readdirSync(target)).toEqual([]);
    });
  });
});
