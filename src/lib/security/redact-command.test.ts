import { describe, it, expect } from 'vitest';
import { redactCommandText } from './redact-command';

describe('redactCommandText', () => {
  it('should mask environment variables and command line arguments', () => {
    const input = 'API_KEY=secret_value mysql -u root -psecret';
    const expected = 'API_KEY=******** mysql -u root -p********';
    expect(redactCommandText(input)).toBe(expected);
  });

  it('should handle mysql, mariadb, sshpass -p flags', () => {
    const input = 'mysql -u root -psecret';
    const expected = 'mysql -u root -p********';
    expect(redactCommandText(input)).toBe(expected);
    
    const input2 = 'mariadb -u user -pmy_password';
    const expected2 = 'mariadb -u user -p********';
    expect(redactCommandText(input2)).toBe(expected2);
    
    const input3 = 'sshpass -p hunter2 ssh user@host';
    const expected3 = 'sshpass -p ******** ssh user@host';
    expect(redactCommandText(input3)).toBe(expected3);
  });

  it('should leave -p flags elsewhere unchanged', () => {
    const input = 'docker run -p 8080:80 nginx';
    const expected = 'docker run -p 8080:80 nginx';
    expect(redactCommandText(input)).toBe(expected);
    
    const input2 = 'mkdir -p /srv/x';
    const expected2 = 'mkdir -p /srv/x';
    expect(redactCommandText(input2)).toBe(expected2);
  });

  it('should handle HTTP auth headers', () => {
    const input = "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' https://x";
    const expected = "curl -H 'Authorization: Bearer ********' https://x";
    expect(redactCommandText(input)).toBe(expected);
    
    const input2 = "curl -H 'authorization:Bearer abc123' https://x";
    const expected2 = "curl -H 'authorization:Bearer ********' https://x";
    expect(redactCommandText(input2)).toBe(expected2);
  });

  it('should handle URL credentials', () => {
    const input = 'curl https://user:pass@host';
    const expected = 'curl https://user:********@host';
    expect(redactCommandText(input)).toBe(expected);
  });

  it('should handle known token shapes', () => {
    const input = 'ghp_1234567890abcdef1234567890abcdef12345678';
    const expected = '********';
    expect(redactCommandText(input)).toBe(expected);
    
    const input2 = 'sk-12345678901234567890123456789012345678901234567890';
    const expected2 = '********';
    expect(redactCommandText(input2)).toBe(expected2);
    
    const input3 = 'xoxb-12345678901234567890123456789012';
    const expected3 = '********';
    expect(redactCommandText(input3)).toBe(expected3);
    
    const input4 = 'AKIAIOSFODNN7EXAMPLE';
    const expected4 = '********';
    expect(redactCommandText(input4)).toBe(expected4);
    
    const input5 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig';
    const expected5 = '********';
    expect(redactCommandText(input5)).toBe(expected5);

    const input6 = 'ptr_kT3n+Zq0v8Yb/9XwL2mHcR5uJp1sGdE7aN4oQiBf6Vk=';
    const expected6 = '********';
    expect(redactCommandText(input6)).toBe(expected6);
    expect(redactCommandText(`before ${input6} after`)).toBe('before ******** after');
  });

  it('should handle lowercase assignments in URLs', () => {
    const input = 'curl https://user:pass@example.com?token=secret&x=1';
    const expected = 'curl https://user:********@example.com?token=********&x=1';
    expect(redactCommandText(input)).toBe(expected);
  });

  it('should handle multi-line scripts', () => {
    const input = `API_KEY=secret_value
mysql -u root -psecret
curl -H 'Authorization: Bearer token123' https://example.com`;
    
    const expected = `API_KEY=********
mysql -u root -p********
curl -H 'Authorization: Bearer ********' https://example.com`;
    
    expect(redactCommandText(input)).toBe(expected);
  });

  it('should leave unchanged commands without secrets', () => {
    const input = 'echo hello';
    const expected = 'echo hello';
    expect(redactCommandText(input)).toBe(expected);
  });
});

describe('redactCommandText leaves ordinary text alone', () => {
  it('keeps hostnames, image names and options that look a little like tokens', () => {
    for (const s of ['docker pull ghcr.io/reallango/bosun:sha-1d1c78a', 'ssh admin@host.example.com', 'curl https://example.com/a.b.c?page=2',
      'export PATH=/usr/bin:$PATH', 'tar -xzf backup.tar.gz -C /srv', 'git log --format=%H -n 3']) {
      expect(redactCommandText(s), s).toBe(s);
    }
  });
  it('hides export SECRET=x, --token x and keeps CRLF', () => {
    expect(redactCommandText('export DB_PASSWORD=pw\r\ncloudflared tunnel run --token abc')).toBe('export DB_PASSWORD=********\r\ncloudflared tunnel run --token ********');
  });
  it('hides X-Api-Key headers and mysqldump passwords', () => {
    expect(redactCommandText("curl -H 'X-Api-Key: k123' x")).toBe("curl -H 'X-Api-Key: ********' x");
    expect(redactCommandText('mysqldump -uroot -phunter2 db > d.sql')).toBe('mysqldump -uroot -p******** db > d.sql');
  });
});
