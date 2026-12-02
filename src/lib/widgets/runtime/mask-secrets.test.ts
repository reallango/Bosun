import { describe, it, expect } from 'vitest';
import { 
  MASK, 
  isSecretKey, 
  maskEnvList, 
  maskEnvText, 
  maskArgs, 
  maskCommandLine, 
  maskComposeText 
} from './mask-secrets';

describe('isSecretKey', () => {
  it('should identify secret names', () => {
    expect(isSecretKey('PASSWORD')).toBe(true);
    expect(isSecretKey('API_TOKEN')).toBe(true);
    expect(isSecretKey('SECRET_KEY')).toBe(true);
    expect(isSecretKey('AUTH_TOKEN')).toBe(true);
    expect(isSecretKey('CREDENTIALS')).toBe(true);
  });

  it('should identify KEY suffixes', () => {
    expect(isSecretKey('MASTER_KEY')).toBe(true);
    expect(isSecretKey('ACCESS_KEY')).toBe(true);
    expect(isSecretKey('API_KEY')).toBe(true);
    expect(isSecretKey('AUTH_SECRET')).toBe(true);
  });

  it('should not mask non-secret names', () => {
    expect(isSecretKey('PATH')).toBe(false);
    expect(isSecretKey('HOME')).toBe(false);
    expect(isSecretKey('TZ')).toBe(false);
    expect(isSecretKey('USER')).toBe(false);
  });
});

describe('maskEnvList', () => {
  it('should mask secret environment variables', () => {
    const env = ['A=1', 'API_TOKEN=abc'];
    const result = maskEnvList(env);
    expect(result).toEqual(['A=1', 'API_TOKEN=********']);
  });

  it('should not mask non-secret environment variables', () => {
    const env = ['PATH=/usr/bin', 'HOME=/home/user'];
    const result = maskEnvList(env);
    expect(result).toEqual(['PATH=/usr/bin', 'HOME=/home/user']);
  });

  it('should handle empty values', () => {
    const env = ['A=1', 'EMPTY='];
    const result = maskEnvList(env);
    expect(result).toEqual(['A=1', 'EMPTY=']);
  });

  it('should not mask entries without "="', () => {
    const env = ['A=1', 'export PATH=/usr/bin'];
    const result = maskEnvList(env);
    expect(result).toEqual(['A=1', 'export PATH=/usr/bin']);
  });
});

describe('maskEnvText', () => {
  it('should mask secret environment variables in text', () => {
    const text = 'A=1\nAPI_TOKEN=abc';
    const result = maskEnvText(text);
    expect(result).toEqual('A=1\nAPI_TOKEN=********');
  });

  it('should handle export prefix', () => {
    const text = 'export API_TOKEN=abc';
    const result = maskEnvText(text);
    expect(result).toEqual('export API_TOKEN=********');
  });

  it('should preserve comments and blank lines', () => {
    const text = '# Comment\nA=1\n\nAPI_TOKEN=abc';
    const result = maskEnvText(text);
    expect(result).toEqual('# Comment\nA=1\n\nAPI_TOKEN=********');
  });

  it('should handle indented lines', () => {
    const text = '    API_TOKEN=abc';
    const result = maskEnvText(text);
    expect(result).toEqual('    API_TOKEN=********');
  });
});

describe('maskArgs', () => {
  it('should mask secret command arguments', () => {
    const args = ['--token', 'abc'];
    const result = maskArgs(args);
    expect(result).toEqual(['--token', '********']);
  });

  it('should handle --key=value format', () => {
    const args = ['--token=abc'];
    const result = maskArgs(args);
    expect(result).toEqual(['--token=********']);
  });

  it('should not mask non-secret arguments', () => {
    const args = ['--verbose', '--output', 'file.txt'];
    const result = maskArgs(args);
    expect(result).toEqual(['--verbose', '--output', 'file.txt']);
  });
});

describe('maskCommandLine', () => {
  it('should mask secret command line arguments', () => {
    const cmd = '--token abc';
    const result = maskCommandLine(cmd);
    expect(result).toEqual('--token ********');
  });

  it('should handle quoted values', () => {
    const cmd = '--token="abc"';
    const result = maskCommandLine(cmd);
    expect(result).toEqual('--token="********"');
  });

  it('should handle KEY=value format', () => {
    const cmd = 'API_TOKEN=abc';
    const result = maskCommandLine(cmd);
    expect(result).toEqual('API_TOKEN=********');
  });
});

describe('maskComposeText', () => {
  it('should mask secret values in compose file', () => {
    const yaml = 'services:\n  app:\n    environment:\n      - API_TOKEN=abc';
    const result = maskComposeText(yaml);
    expect(result).toEqual('services:\n  app:\n    environment:\n      - API_TOKEN=********');
  });

  it('should handle command and entrypoint', () => {
    const yaml = 'services:\n  app:\n    command: --token abc';
    const result = maskComposeText(yaml);
    expect(result).toEqual('services:\n  app:\n    command: --token ********');
  });

  it('should handle map form', () => {
    const yaml = 'services:\n  app:\n    environment:\n      API_TOKEN: abc';
    const result = maskComposeText(yaml);
    expect(result).toEqual('services:\n  app:\n    environment:\n      API_TOKEN: ********');
  });

  it('should not mask non-secret values', () => {
    const yaml = 'services:\n  app:\n    environment:\n      PATH: /usr/bin';
    const result = maskComposeText(yaml);
    expect(result).toEqual('services:\n  app:\n    environment:\n      PATH: /usr/bin');
  });
});

describe('custom replacer', () => {
  it('should use custom replacer function', () => {
    const env = ['API_TOKEN=abc'];
    const result = maskEnvList(env, (value, name) => `MASKED_${name}`);
    expect(result).toEqual(['API_TOKEN=MASKED_API_TOKEN']);
  });
});

describe('values the first version got wrong', () => {
  it('keeps everything after the first "=" as the value', () => {
    expect(maskEnvList(['TOKEN=a=b=c'], v => `[${v}]`)).toEqual(['TOKEN=[a=b=c]']);
    expect(maskEnvList(['OPTS=a=b'])).toEqual(['OPTS=a=b']);
  });

  it('does not add "export" and keeps CRLF line endings', () => {
    expect(maskEnvText('A=1\r\nAPI_TOKEN=abc\r\n')).toBe('A=1\r\nAPI_TOKEN=********\r\n');
    expect(maskEnvText('  MASTER_KEY=x')).toBe('  MASTER_KEY=********');
  });

  it('hides the value after a secret flag and keeps the spacing', () => {
    expect(maskArgs(['tunnel', 'run', '--token', 'eyJh', '--loglevel', 'info'])).toEqual(['tunnel', 'run', '--token', MASK, '--loglevel', 'info']);
    expect(maskCommandLine('tunnel  run --token eyJh')).toBe('tunnel  run --token ********');
    expect(maskArgs(['--password', '--verbose'])).toEqual(['--password', '--verbose']);
  });

  it('leaves variable references alone', () => {
    expect(maskEnvList(['API_TOKEN=${API_TOKEN}', 'AUTH_SECRET=$AUTH_SECRET'])).toEqual(['API_TOKEN=${API_TOKEN}', 'AUTH_SECRET=$AUTH_SECRET']);
    expect(maskComposeText('      API_TOKEN: ${API_TOKEN:-x}')).toBe('      API_TOKEN: ${API_TOKEN:-x}');
    expect(maskCommandLine('run --token $TOKEN')).toBe('run --token $TOKEN');
  });

  it('masks compose files in every form and keeps quotes and line endings', () => {
    const yaml = [
      'services:',
      '  app:',
      '    image: x',
      '    command: tunnel run --token abc',
      '    environment:',
      '      - "MASTER_KEY=k1"',
      "      - 'AUTH_SECRET=s1'",
      '      - TZ=UTC',
      '      DB_PASSWORD: "p w"',
      '      HOME: /root',
      '      api-key: k2 # comment',
      '      NESTED_TOKEN:',
      '        - a',
    ].join('\r\n');
    expect(maskComposeText(yaml).split('\r\n')).toEqual([
      'services:',
      '  app:',
      '    image: x',
      '    command: tunnel run --token ********',
      '    environment:',
      '      - "MASTER_KEY=********"',
      "      - 'AUTH_SECRET=********'",
      '      - TZ=UTC',
      '      DB_PASSWORD: "********"',
      '      HOME: /root',
      '      api-key: ******** # comment',
      '      NESTED_TOKEN:',
      '        - a',
    ]);
  });
});

describe('short password names are whole segments', () => {
  it('treats the short forms as secret when they are a segment of the name', () => {
    for (const name of ['TADMIN_PW', 'PW', 'DB_PW', 'ROOT_PW_FILE', 'adminPw', 'dbPass', 'MYSQL_ROOT_PASS', 'SMTP_PASS', 'pw.admin', 'PASS_PHRASE'])
      expect(isSecretKey(name), name).toBe(true);
  });

  it('does not treat a short form inside a longer word as secret', () => {
    for (const name of ['PWM_CHANNEL', 'SPWAN', 'PINNED', 'POWER', 'TZ', 'PUID', 'PGID'])
      expect(isSecretKey(name), name).toBe(false);
  });

  it('keeps the names that already matched (substring rule) secret', () => {
    for (const name of ['DB_PASSWORD', 'API_TOKEN', 'MASTER_KEY', 'COMPASS_URL'])
      expect(isSecretKey(name), name).toBe(true);
  });

  it('masks a TADMIN_PW value in env text, arguments and compose', () => {
    expect(maskEnvText('TZ=UTC\nTADMIN_PW=example-value')).toBe('TZ=UTC\nTADMIN_PW=********');
    expect(maskEnvList(['TADMIN_PW=example-value'])).toEqual(['TADMIN_PW=********']);
    expect(maskArgs(['TADMIN_PW=example-value'])).toEqual(['TADMIN_PW=********']);
    expect(maskArgs(['run', '--pw', 'example-value'])).toEqual(['run', '--pw', '********']);
    expect(maskComposeText('    environment:\n      - TADMIN_PW=example-value')).toBe('    environment:\n      - TADMIN_PW=********');
    expect(maskComposeText('    environment:\n      TADMIN_PW: example-value')).toBe('    environment:\n      TADMIN_PW: ********');
  });

  it('seals and opens a TADMIN_PW value again for the same scope', async () => {
    const { sealDeep, unsealDeep } = await import('./sealed-secrets');
    const scope = { serverId: 'server-1', target: 'web' };
    // The shape stack_get returns: an .env text, a compose text, the environment as a list and a structured field.
    const original = {
      env: 'TZ=UTC\nTADMIN_PW=example-value',
      yaml: 'services:\n  web:\n    environment:\n      - TADMIN_PW=example-value\n      TADMIN_PW: example-value',
      list: ['TADMIN_PW=example-value'],
      settings: { TADMIN_PW: 'example-value' },
    };
    const sealed = sealDeep(original, scope, 'test-master-key');
    expect(JSON.stringify(sealed)).not.toContain('example-value');
    expect(JSON.stringify(sealed)).toContain('bosun-sealed:');
    expect(unsealDeep(sealed, scope, 'test-master-key')).toEqual(original);
  });
});
