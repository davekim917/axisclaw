import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it } from 'vitest';

import contextualSecretShapes from '../tests/fixtures/contextual-secret-shapes.json' with { type: 'json' };
import knownSecretShapes from '../tests/fixtures/mcp-known-secret-shapes.json' with { type: 'json' };
import {
  _clearSecretsForTest,
  containsSecret,
  registerSecrets,
  registerSecretsFromEnv,
  scrubSecrets,
} from './secret-scrubber.js';

describe('secret-scrubber', () => {
  beforeEach(() => _clearSecretsForTest());

  it('returns text unchanged when nothing is registered AND no secret shapes match', () => {
    expect(scrubSecrets('My regular sentence with no secrets.')).toBe('My regular sentence with no secrets.');
  });

  it('scrubs secret shapes even when .env registry is empty', () => {
    expect(scrubSecrets('Authorization: Bearer abcdefghijklmnop ok')).toBe('Authorization: [REDACTED] ok');
    expect(scrubSecrets('tok ghp_1234567890abcdefghij end')).toBe('tok [REDACTED] end');
    expect(scrubSecrets('tok xoxb-1234-abcd-efgh end')).toBe('tok [REDACTED] end');
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456';
    expect(scrubSecrets(`jwt ${jwt} end`)).toBe('jwt [REDACTED] end');
  });

  it('scans hostile JWT-like input within a fixed budget', () => {
    const hostile = [
      'eyJ-'.repeat(100_000),
      'eyJ-_'.repeat(50_000),
      'a-'.repeat(50_000) + 'eyJ-'.repeat(50_000),
      '_-eyJ'.repeat(50_000),
      'eyJ-'.repeat(500) + 'a'.repeat(10) + '.' + 'b'.repeat(100_000),
      'eyJ' + 'a'.repeat(400_000),
      ('eyJ' + 'a'.repeat(3_000) + '.' + 'b'.repeat(4_096) + ' ').repeat(50),
    ];
    const overlapping = ('proxy-eyJ' + 'a'.repeat(3_000) + '.').repeat(50) + 'sig123456';
    const started = performance.now();
    for (const text of hostile) expect(scrubSecrets(text)).toBe(text);
    expect(scrubSecrets(overlapping)).toBe('proxy-[REDACTED]');
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it.each([
    [
      'decorated with a prefix',
      `proxy-${'eyJhbGciOiJIUzI1NiJ9'}.eyJzdWIiOiIxIn0.abc123def456 end`,
      'proxy-[REDACTED] end',
    ],
    [
      'with a 2,051-character header segment',
      `jwt eyJ${'a'.repeat(2_048)}.eyJzdWIiOiIxIn0.abc123def456 end`,
      'jwt [REDACTED] end',
    ],
    [
      'with an x5c-length header segment',
      `jwt eyJ${'a'.repeat(4_000)}.eyJzdWIiOiIxIn0.abc123def456 end`,
      'jwt [REDACTED] end',
    ],
    [
      'with an x5c-length header segment behind a hyphen prefix',
      `proxy-eyJ${'a'.repeat(4_000)}.eyJzdWIiOiIxIn0.abc123def456 end`,
      'proxy-[REDACTED] end',
    ],
    [
      'with a 2,052-character header segment behind a multi-hyphen prefix',
      `my-proxy-eyJ${'a'.repeat(2_049)}.eyJzdWIiOiIxIn0.abc123def456 end`,
      'my-proxy-[REDACTED] end',
    ],
    [
      'whose base64url signature ends in a hyphen before whitespace',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def45- end',
      'jwt [REDACTED] end',
    ],
    [
      'whose base64url signature ends in a hyphen at end of input',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def45-',
      '[REDACTED]',
    ],
    [
      'overlapping a later JWT in dot-separated text without leaving its signature visible',
      `proxy-eyJ${'a'.repeat(2_050)}.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456 end`,
      'proxy-[REDACTED] end',
    ],
    [
      'overlapping a later JWT whose signature ends in a hyphen',
      `proxy-eyJ${'a'.repeat(2_050)}.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def45- end`,
      'proxy-[REDACTED] end',
    ],
    [
      'overlapping a later JWT at segment 3 without leaving its payload or signature visible',
      `proxy-eyJ${'a'.repeat(2_050)}.payload1.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456 end`,
      'proxy-[REDACTED] end',
    ],
    [
      'when two separate JWTs appear in the same text',
      'a eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456 b eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyIn0.xyz789012 end',
      'a [REDACTED] b [REDACTED] end',
    ],
    [
      'overlapping a later JWT without a hyphen prefix without leaving its signature visible',
      'eyJhbGciOiJIUzI1NiJ9.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456 end',
      '[REDACTED] end',
    ],
    [
      'with an eyJ payload directly followed by a colon-labelled password',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: fakeValue-123',
      '[REDACTED]: [redacted]',
    ],
    [
      'with an eyJ payload directly followed by an equals-labelled password',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.password=fakeValue-123',
      '[REDACTED]=[redacted]',
    ],
    [
      'with an eyJ payload followed by a comma-separated unset env password and labelled password',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.DB_PASSWORD=unset,Password: fakeValue-123',
      '[REDACTED]=[redacted] [redacted]',
    ],
    [
      'with an eyJ payload followed by a comma-separated unset password and prefixed env password',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password=unset,DB_PASSWORD: fakeValue-123',
      '[REDACTED]=[redacted] [redacted]',
    ],
    [
      'with an eyJ payload followed by nested Password and is-labelled password',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: password is fakeValue-123',
      '[REDACTED]: password is [redacted]',
    ],
    [
      'with an eyJ payload followed by a prefixed env-style password containing another JWT',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.DB_PASSWORD=fakeValue-123-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyIn0.xyz789012',
      '[REDACTED]=[REDACTED]',
    ],
    [
      'with a non-eyJ payload directly followed by a colon-labelled password',
      'eyJhbGciOiJIUzI1NiJ9.payload12345.abc123def456.Password: fakeValue-123',
      '[REDACTED].Password: [redacted]',
    ],
    [
      'with a non-eyJ payload directly followed by an equals-labelled password',
      'eyJhbGciOiJIUzI1NiJ9.payload12345.abc123def456.password=fakeValue-123',
      '[REDACTED].password=[redacted]',
    ],
    [
      'with a 2,051-character hyphen-prefixed header overlapping a JWT followed by a labelled password',
      `proxy-eyJ${'a'.repeat(2_048)}.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: fakeValue-123`,
      'proxy-[REDACTED]: [redacted]',
    ],
    [
      'with a prefixed overlapping long-header JWT directly followed by a labelled password',
      `proxy-eyJ${'a'.repeat(2_050)}.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: fakeValue-123`,
      'proxy-[REDACTED]: [redacted]',
    ],
    [
      'with chained long hyphen-prefixed JWTs directly followed by a labelled password',
      `proxy-eyJ${'a'.repeat(2_050)}.foo-eyJ${'b'.repeat(2_050)}.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: fakeValue-123`,
      'proxy-[REDACTED]: [redacted]',
    ],
    [
      'with a prefixed overlapping segment-3 long-header JWT directly followed by a labelled password',
      `proxy-eyJ${'a'.repeat(2_050)}.foo.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: fakeValue-123`,
      'proxy-[REDACTED]: [redacted]',
    ],
    [
      'with a prefixed overlapping trailing-hyphen JWT directly followed by a labelled password',
      `proxy-eyJ${'a'.repeat(2_050)}.eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def45-.Password: fakeValue-123`,
      'proxy-[REDACTED]: [redacted]',
    ],
    [
      'when a JWT appears as the value of a labelled password',
      'Password: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456',
      'Password: [REDACTED]',
    ],
    [
      'when a JWT-shaped prefix is followed by password text inside a labelled password value',
      'Password: eyJabcdefghij.1234.5678!FakePass-123',
      'Password: [REDACTED]',
    ],
    [
      'when a JWT appears as a token assignment value',
      'token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456',
      'token=[REDACTED]',
    ],
    [
      'when a labelled password appears before a separate JWT',
      'Password: Fake-Pw-1 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456',
      'Password: [redacted] jwt [REDACTED]',
    ],
    [
      'with an eyJ payload followed by a password value that itself embeds a JWT',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456.Password: fakeValue-123-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIyIn0.xyz789012',
      '[REDACTED]: [REDACTED]',
    ],
  ])('redacts a JWT %s', (_why, input, expected) => {
    const scrubbed = scrubSecrets(input);
    expect(scrubbed).toBe(expected);
    expect(scrubSecrets(scrubbed)).toBe(scrubbed);
    expect((JSON.parse(scrubSecrets(JSON.stringify({ text: input }))) as { text: string }).text).toBe(expected);
  });

  // No length-based catch-all: identifiers are preserved even when long.
  // Novel-vendor opaque tokens without a prefix pattern are accepted
  // residual risk; the fix when one shows up is a one-line prefix rule.
  it('does NOT scrub long snake_case identifiers (dbt/table names)', () => {
    const tbl = 'fct_customer_breakback_allocation_by_market_parent_sku_customer';
    expect(scrubSecrets(`Building ${tbl} as a hybrid table`)).toBe(`Building ${tbl} as a hybrid table`);
  });

  it('does NOT scrub long SCREAMING_SNAKE identifiers', () => {
    const tbl = 'CUSTOMER_BREAKBACK_ALLOCATION_BY_MARKET_PARENT_SKU';
    expect(scrubSecrets(`Target: ${tbl} done`)).toBe(`Target: ${tbl} done`);
  });

  it('does NOT scrub UUIDs, SHAs, digests, or random mixed-case identifiers', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const sha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const digest = 'sha256:aB3cD4eF5gH6iJ7kL8mN9oP0qR1sT2uV3wX4yZ';
    expect(scrubSecrets(`${uuid} ${sha} ${digest}`)).toBe(`${uuid} ${sha} ${digest}`);
  });

  it('scrubs URL query param secrets', () => {
    expect(scrubSecrets('https://api.example.com/v1?api_key=xxx&other=ok')).toBe(
      'https://api.example.com/v1?api_key=[REDACTED]&other=ok',
    );
  });

  it('redacts a registered value', () => {
    registerSecrets({ ANTHROPIC_API_KEY: 'sk-ant-1234567890abcdef' });
    expect(scrubSecrets('Key: sk-ant-1234567890abcdef ok')).toBe('Key: [REDACTED] ok');
  });

  it('redacts multiple occurrences of the same value', () => {
    registerSecrets({ T: 'abcdefgh' });
    expect(scrubSecrets('abcdefgh-abcdefgh')).toBe('[REDACTED]-[REDACTED]');
  });

  it('redacts multiple distinct secrets independently', () => {
    registerSecrets({ A: 'aaaaaaaa', B: 'bbbbbbbb' });
    expect(scrubSecrets('one aaaaaaaa two bbbbbbbb three')).toBe('one [REDACTED] two [REDACTED] three');
  });

  it('ignores values shorter than the minimum length', () => {
    registerSecrets({ SHORT: 'abc' });
    expect(scrubSecrets('abc abc abc')).toBe('abc abc abc');
  });

  it('ignores empty values', () => {
    registerSecrets({ EMPTY: '' });
    expect(scrubSecrets('anything')).toBe('anything');
  });

  it('returns text unchanged when text is empty', () => {
    registerSecrets({ A: 'aaaaaaaa' });
    expect(scrubSecrets('')).toBe('');
  });
});

describe('credential shapes', () => {
  beforeEach(() => _clearSecretsForTest());
  const known = knownSecretShapes as Array<{ name: string; value: string; redactedOutbound?: boolean }>;
  const contextual = contextualSecretShapes as Array<{ name: string; text: string; secret: string }>;

  it.each(known.filter((shape) => shape.redactedOutbound !== false).map(({ name, value }) => [name, value]))(
    'redacts and detects the vendor shape %s',
    (_name, value) => {
      const text = `seen: ${value} end`;
      expect(scrubSecrets(text)).not.toContain(value);
      expect(containsSecret(text)).toBe(true);
    },
  );

  it.each([
    ...known.filter((shape) => shape.redactedOutbound === false).map(({ name, value }) => [name, `seen: ${value} end`]),
    ...contextual.map(({ name, text }) => [name, text]),
  ])('detects %s, which only withholding acts on', (_name, text) => {
    expect(containsSecret(text)).toBe(true);
  });

  it('detects a token used as a JSON key, which the JSON-preserving scrub leaves in place', () => {
    const key = `ghp_${'Fx7'.repeat(8)}`;
    expect(containsSecret(JSON.stringify({ [key]: 1 }))).toBe(true);
  });

  it('detects in linear time on 1 MB adversarial inputs', () => {
    const size = 1 << 20;
    const inputs = [
      ` ${'aa:('.repeat(size / 4)}`,
      'a: '.repeat(size / 3),
      `${'x'.repeat(63)}:`.repeat(size / 64),
      'token is '.repeat(size / 9),
      'A9b'.repeat(size / 3),
      '| a | '.repeat(size / 6),
      `${'a.'.repeat(size / 2)}:`,
      '"a":'.repeat(size / 4),
      '--passwordx '.repeat(size / 12),
      `a://${'b'.repeat(size)}`,
    ];
    for (const text of inputs) {
      const started = performance.now();
      containsSecret(text);
      expect(performance.now() - started, text.slice(0, 12)).toBeLessThan(5_000);
    }
  });

  it('detects a registered value in any form', () => {
    registerSecrets({ FIXTURE_SERVICE_KEY: 'opaque-value-without-a-known-shape' });
    expect(containsSecret('see opaque-value-without-a-known-shape here')).toBe(true);
  });

  it.each([
    'Context tokens: 150k/200k',
    'tokenizer: cl100k_base',
    'credentials: /path/app1.json',
    'secrets: github-app1',
    'token: https://example.com/oauth2/token',
    'the token is src/modules/oauth2/handler.ts',
    'A note about -----BEGIN PRIVATE KEY----- markers, and the rest of it stays.',
    'Bearer authentication failed for the proxy.',
  ])('leaves ordinary text %j unredacted for delivery and logs', (text) => {
    expect(scrubSecrets(text)).toBe(text);
  });

  it('keeps the query parameters after a redacted one', () => {
    expect(scrubSecrets('see /cb?access_token=x1y2z3&next=/home')).toBe('see /cb?access_token=[REDACTED]&next=/home');
  });

  it.each(['Context tokens: 150k/200k', 'tokenizer: cl100k_base', 'max_tokens: 4096', 'The token is expired.'])(
    'does not detect %j',
    (text) => {
      expect(containsSecret(text)).toBe(false);
    },
  );
});

describe('labelled passwords', () => {
  beforeEach(() => _clearSecretsForTest());

  // Every row also runs inside a delivery envelope, which is scrubbed as the raw JSON string.
  const viaEnvelope = (text: string) => (JSON.parse(scrubSecrets(JSON.stringify({ text }))) as { text: string }).text;

  const redacted: Array<[string, string]> = [
    ['Password: Hunter2-xyz', 'Password: [redacted]'],
    ['password is `p4ss!word`', 'password is `[redacted]`'],
    ['user: qa1@example.invalid / pw: Xy7#kq2 then sign in', 'user: qa1@example.invalid / pw: [redacted] then sign in'],
    ['**Password:** ToyOnly77', '**Password:** [redacted]'],
    ['DB_PASSWORD=Fake-Only-42', 'DB_PASSWORD=[redacted]'],
    ['the passcode is Fake-4417 for the door', 'the passcode is [redacted] for the door'],
    [
      'Seat 1\nPassword: Fake-Pw-1\nSeat 2\nPassword: Fake-Pw-2',
      'Seat 1\nPassword: [redacted]\nSeat 2\nPassword: [redacted]',
    ],
    ['Your PWD = Mixed9Case and the rest stays', 'Your PWD = [redacted] and the rest stays'],
    ['| qa1 | Password: Fake-Pw-9| Account |', '| qa1 | Password: [redacted]| Account |'],
    [
      'Join https://meet.example.invalid/j/1?passcode=Fake99xx&lang=en now',
      'Join https://meet.example.invalid/j/1?passcode=[redacted]&lang=en now',
    ],
    ['see ?db_password=Fake99xx&amp;lang=en', 'see ?db_password=[redacted]&amp;lang=en'],
    ['Password: password: ToyOnly77', 'Password: password: [redacted]'],
    ['Password: "Ab1,pw=X7"', 'Password: "[redacted]"'],
    ['pw: pw-Fake99x', 'pw: [redacted]'],
    ['Password: Abc-12"tail', 'Password: [redacted]"tail'],
    ['Password: Abc-12\\tail', 'Password: [redacted]\\tail'],
  ];

  const unchanged = [
    'reset your password',
    'Go to the password field and type it there.',
    'the password is in OneCLI',
    'password reset link sent',
    'Password: (stored in the vault)',
    'Set it in .env:\n```\nPASSWORD=${VAR}\nAPI_KEY=$API_KEY\n```',
    'Password: stored in OneCLI',
    'A note on the password: it lives in OneCLI',
    'Rotate password: QA seats',
    'The password is case-sensitive.',
    'the password is 12 characters long',
    'the passcode is 4417 for the door',
    'Passwords: 1,234 reset requests',
    'password: n/a',
    'password: none',
    'Password: TBD',
    'Password: unset',
    'Password: empty',
    'Password: ***',
    '| Password: n/a| Account |',
    'WHERE password = :password;',
    'WHERE password = ? AND user = $1',
    'WHERE password_hash = crypt($1, password_hash)',
    'SET password = EXCLUDED.password;',
    'Password: 98.4% of resets succeeded',
    'API key: rotated in OneCLI',
    'secret: none',
    'The client secret is stored in the vault.',
    'Secret: OPENAI_API_KEY',
    '🔐 New secret: github-deploy-token',
    'password: string;',
    'const password = process.env.DB_PASSWORD;',
    'pwd: /workspace/agent',
    'Run `pwd` to see where you are.',
    'Input tokens: 12,345',
    "The password's expiry moved to Friday.",
    'Password: [redacted]',
    'Password: [REDACTED]',
    'Password: ********',
    'password: https://vault.example.invalid/item/9',
    'Password: vault/items/12345',
    'Password: vault/items/12345+backup',
    '{"password":"ToyOnly77"}',
  ];

  it.each(redacted)('redacts %j', (input, expected) => {
    expect(scrubSecrets(input)).toBe(expected);
    expect(viaEnvelope(input)).toBe(expected);
  });

  it.each(unchanged)('leaves %j unchanged', (input) => {
    expect(scrubSecrets(input)).toBe(input);
    expect(viaEnvelope(input)).toBe(input);
  });

  it('keeps a raw delivery envelope valid JSON', () => {
    expect(scrubSecrets('{"text":"Password: Hunter2-xyz"}')).toBe('{"text":"Password: [redacted]"}');
    expect(scrubSecrets('{"text":"Use -u name:FakeOnly77"}')).toBe('{"text":"Use -u [REDACTED]"}');
    expect(scrubSecrets('{"password":"x"}')).toBe('{"password":"x"}');
    const escaped = scrubSecrets(JSON.stringify({ text: 'Password: Abc-12"tail and Abc\\12' }));
    expect(JSON.parse(escaped)).toEqual({ text: 'Password: [redacted]"tail and Abc\\12' });
  });

  it.each([
    'Upload titled "Reset guide: https://example.invalid/reset?password=".',
    'Use -H X-API-Key: "example"',
    'Use -H "X-API-Key: Fake-Key-1" and -H X-API-Key: Fake2"x',
    'open ?token=Fake9\\x and Authorization: Bearer Fake"9',
  ])('scrubs %j inside an envelope to valid JSON with the same text as plain', (input) => {
    expect(viaEnvelope(input)).toBe(scrubSecrets(input));
  });

  it('scrubs a JSON envelope per string value, leaving keys, numbers and structure byte-identical', () => {
    const question = JSON.stringify({
      type: 'ask_question',
      question: 'Use -H X-API-Key: Fake-Key-1',
      options: [{ label: 'Done', value: 'done' }],
    });
    expect(JSON.parse(scrubSecrets(question))).toMatchObject({ question: 'Use -H [REDACTED]' });
    expect(viaEnvelope('Authorization:\tBearer ToyOnly77')).toBe('Authorization: [REDACTED]');
    expect(scrubSecrets('Authorization:\tBearer ToyOnly77')).toBe('Authorization: [REDACTED]');
    expect(scrubSecrets('{"event_id":9007199254740993,"note":"Password: Fake-Pw-1"}')).toBe(
      '{"event_id":9007199254740993,"note":"Password: [redacted]"}',
    );
    expect(scrubSecrets('{ "Password: Fake-Pw-1" : "kept" }')).toBe('{ "Password: Fake-Pw-1" : "kept" }');
    const deep = '['.repeat(12_000) + '"Password: Fake-Pw-1"' + ']'.repeat(12_000);
    expect(scrubSecrets(deep)).toBe('['.repeat(12_000) + '"Password: [redacted]"' + ']'.repeat(12_000));
  });

  it('gives the same output when run twice', () => {
    const inputs = [...redacted.map(([input]) => input), ...unchanged, 'pw=password=Fake99x', ':password=Fake99x'];
    for (const input of inputs) {
      for (const text of [input, JSON.stringify({ text: input })]) {
        const once = scrubSecrets(text);
        expect(scrubSecrets(once)).toBe(once);
      }
    }
  });

  it('leaves choice options byte-identical', () => {
    const question = JSON.stringify({
      type: 'ask_question',
      questionId: 'q1',
      title: 'Next step',
      options: [
        { label: 'Reset password', value: 'reset_password' },
        { label: 'Password field', value: 'password' },
      ],
    });
    expect(scrubSecrets(question)).toBe(question);
  });

  it('scrubs 100k-character hostile input within a fixed budget', () => {
    const hostile = [
      'Password: a' + '!'.repeat(100_000) + 'b',
      'secret:word!'.repeat(8_400),
      'pw:'.repeat(33_000),
      'password=' + 'x'.repeat(100_000),
      'password is '.repeat(8_400),
      'Password:' + ' '.repeat(100_000) + '/',
      '?password'.repeat(10_000),
      JSON.stringify(Array.from({ length: 20_000 }, (_, i) => `pw: Fake-${i}x`)),
      JSON.stringify({ text: 'x\\"'.repeat(30_000) }),
    ];
    const started = performance.now();
    for (const text of hostile) {
      scrubSecrets(text);
      scrubSecrets(JSON.stringify({ text }));
    }
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe('registerSecretsFromEnv', () => {
  beforeEach(() => _clearSecretsForTest());

  function writeEnv(contents: string): string {
    const file = path.join(os.tmpdir(), `scrubber-test-${Date.now()}-${Math.random()}.env`);
    fs.writeFileSync(file, contents);
    return file;
  }

  it('registers credential-shaped keys', () => {
    const file = writeEnv(
      [
        'ANTHROPIC_API_KEY=sk-ant-1234567890abcdef',
        'SLACK_BOT_TOKEN_EXAMPLE_LABS=xoxb-realtokenvalue123',
        'GOOGLE_OAUTH_CLIENT_SECRET=oauthsecretxyz1234',
        'RENDER_PG_URL_EXAMPLE_LABS_MAIN=postgres://userpass@host/db',
        'RENDER_PG_EXAMPLE_LABS_HOOLI_TENANTS=postgres://anotheruser@host/db2',
      ].join('\n'),
    );
    const count = registerSecretsFromEnv(file);
    expect(count).toBe(5);
    expect(scrubSecrets('key sk-ant-1234567890abcdef end')).toBe('key [REDACTED] end');
    expect(scrubSecrets('slack xoxb-realtokenvalue123 ok')).toBe('slack [REDACTED] ok');
    expect(scrubSecrets('pg postgres://userpass@host/db here')).toBe('pg [REDACTED] here');
    fs.unlinkSync(file);
  });

  it('registers the password of a database URL on its own, however short its other parts are', () => {
    const file = writeEnv('RENDER_PG_URL_EXAMPLE_LABS_MAIN=postgres://app:made-up-pw@db/shop');
    registerSecretsFromEnv(file);
    expect(scrubSecrets('db:5432:*:app:made-up-pw')).toBe('db:5432:*:app:[REDACTED]');
    fs.unlinkSync(file);
  });

  it('does NOT register config-shaped keys (the v1→v2 regression)', () => {
    // These are the actual kinds of keys that over-redacted on Operator's install:
    // short config values whose keys did not match the old NON_SECRET blacklist,
    // so they got scrubbed out of every outbound message.
    const file = writeEnv(
      [
        'NANOCLAW_DEFAULT_AGENT_GROUP_SLACK_EXAMPLE_LABS=example-labs',
        'NANOCLAW_DEFAULT_SESSION_MODE_SLACK_EXAMPLE_LABS=per-sender',
        'ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-7',
        'DISCORD_SLASH_CHANNEL_IDS=1234567890,0987654321',
        'RENDER_WORKSPACE_ID_EXAMPLE_LABS=tea-abcdefghijklmnopqr12',
      ].join('\n'),
    );
    const count = registerSecretsFromEnv(file);
    expect(count).toBe(0);
    expect(scrubSecrets('Hey Operator — example-labs here.')).toBe('Hey Operator — example-labs here.');
    expect(scrubSecrets('Running on claude-opus-4-7.')).toBe('Running on claude-opus-4-7.');
    fs.unlinkSync(file);
  });

  it('handles quoted values and strips the quotes', () => {
    const file = writeEnv('MY_API_KEY="quotedsecret1234"');
    registerSecretsFromEnv(file);
    expect(scrubSecrets('v=quotedsecret1234 end')).toBe('v=[REDACTED] end');
    fs.unlinkSync(file);
  });

  it('skips values shorter than the minimum length', () => {
    const file = writeEnv('SHORT_KEY=abc');
    const count = registerSecretsFromEnv(file);
    expect(count).toBe(0);
    fs.unlinkSync(file);
  });
});
