import { describe, it, expect } from 'vitest';
import { sudoersScript, unlockScript } from './provision-scripts';

describe('provisioning scripts', () => {
  it('installs the sudo rule under a name that sorts last, removes the old name and checks sudo -n', () => {
    const s = sudoersScript('bosun');
    expect(s).toContain('/etc/sudoers.d/zz-bosun-bosun');
    expect(s).toContain('rm -f /etc/sudoers.d/bosun-bosun');
    expect(s).toContain('visudo -cf');
    expect(s).toMatch(/sudo -u bosun sudo -n true .*\|\| exit 4/);
    // The check runs only after a successful install.
    expect(s.indexOf('[ $rc -eq 0 ] || exit $rc')).toBeLessThan(s.indexOf('sudo -n true'));
  });

  it('unlocks only an account that never had a password', () => {
    const s = unlockScript('bosun');
    expect(s).toContain("'!'|'!!') usermod -p '*' bosun");
    expect(s).not.toMatch(/\*\)/); // an account with a real password hash is left alone
  });
});
