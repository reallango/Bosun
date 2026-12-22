import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isValidHeaderName } from './rules';

const read = (name: string) => fs.readFileSync(path.join(process.cwd(), name), 'utf8');

/**
 * nginx forwards request headers it does not know by default, so the hint
 * header (default Cf-Access-Jwt-Assertion) reaches the app unchanged. These
 * checks fail if a later config edit starts stripping it.
 */
describe('the bundled nginx configs pass the hint header through', () => {
  for (const file of ['nginx/nginx.conf', 'nginx/bosun-proxy.conf']) {
    describe(file, () => {
      const conf = read(file);

      it('proxies the app', () => {
        expect(conf).toContain('proxy_pass');
      });

      it('does not hide or clear the hint header', () => {
        expect(conf).not.toMatch(/proxy_hide_header\s+Cf-Access-Jwt-Assertion/i);
        expect(conf).not.toMatch(/proxy_ignore_headers[^;]*Cf-Access-Jwt-Assertion/i);
        expect(conf).not.toMatch(/proxy_set_header\s+Cf-Access-Jwt-Assertion\s+""/i);
      });

      it('does not read the dashed header through an underscore variable (nginx would mangle it)', () => {
        expect(conf).not.toMatch(/\$http_cf_access_jwt_assertion/i);
      });

      it('keeps dashes in a valid header name', () => {
        expect(isValidHeaderName('Cf-Access-Jwt-Assertion')).toBe(true);
      });
    });
  }
});
