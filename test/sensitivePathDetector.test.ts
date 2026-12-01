import { describe, expect, it } from 'vitest';
import {
  isSensitivePath,
  redactSecrets,
} from '../src/security/sensitivePathDetector';

describe('isSensitivePath', () => {
  it('flags environment files', () => {
    expect(isSensitivePath('.env')).toBe(true);
    expect(isSensitivePath('app/.env.local')).toBe(true);
  });

  it('flags key material and certificates', () => {
    expect(isSensitivePath('certs/tls.key')).toBe(true);
    expect(isSensitivePath('server.pem')).toBe(true);
    expect(isSensitivePath('store.p12')).toBe(true);
  });

  it('flags SSH identities', () => {
    expect(isSensitivePath('id_rsa')).toBe(true);
    expect(isSensitivePath('/home/user/.ssh/id_ed25519')).toBe(true);
  });

  it('flags secret stores and credential files', () => {
    expect(isSensitivePath('secrets.json')).toBe(true);
    expect(isSensitivePath('config/secret.yaml')).toBe(true);
    expect(isSensitivePath('.git-credentials')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isSensitivePath('.ENV')).toBe(true);
    expect(isSensitivePath('ID_RSA')).toBe(true);
  });

  it('flags package-registry credentials', () => {
    expect(isSensitivePath('.npmrc')).toBe(true);
    expect(isSensitivePath('.pypirc')).toBe(true);
    expect(isSensitivePath('aws/credentials')).toBe(true);
    expect(isSensitivePath('/home/user/.gem/credentials')).toBe(true);
  });

  it('flags git config (tokens can hide in remote URLs)', () => {
    expect(isSensitivePath('.git/config')).toBe(true);
    expect(isSensitivePath('submodule/.git/config')).toBe(true);
  });

  it('does not flag ordinary source or docs files', () => {
    expect(isSensitivePath('index.ts')).toBe(false);
    expect(isSensitivePath('README.md')).toBe(false);
    expect(isSensitivePath('src/utils/format.ts')).toBe(false);
    expect(isSensitivePath('package.json')).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('redacts api_key=... assignments', () => {
    const out = redactSecrets('api_key=sk-1234567890abcdef');
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain('sk-1234567890abcdef');
  });

  it('redacts key: value style secrets', () => {
    const out = redactSecrets('password: hunter2');
    expect(out).toBe('password: [REDACTED]');
  });

  it('redacts standalone OpenAI-style keys', () => {
    const key = 'sk-' + 'a'.repeat(30);
    expect(redactSecrets(key)).toBe('[REDACTED]');
  });

  it('redacts quoted token assignments', () => {
    const out = redactSecrets("const token = 'supersecretvalue';");
    expect(out).toContain('[REDACTED]');
    expect(out).not.toContain('supersecretvalue');
  });

  it('leaves ordinary text untouched', () => {
    expect(redactSecrets('const total = 42;')).toBe('const total = 42;');
  });
});