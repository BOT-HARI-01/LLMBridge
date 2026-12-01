export const SENSITIVE_PATTERNS = [
  // Environment / secrets files
  /\.(env|env\.[a-zA-Z0-9_]+)$/,
  /\.(key|pem|p12|pfx|jks)$/,
  /id_rsa|id_dsa|id_ecdsa|id_ed25519/,
  /secrets?\.(json|ya?ml|toml|ini|cfg)$/,
  /\.git-credentials$/,
  /netrc$/,
  // Common secret filenames
  /\.secret/,
  /\.password/,
  /\.token/,
  // Package registry credentials
  /\.npmrc$/,
  /\.pypirc$/,
  /\.gem\/credentials$/,
  /(^|\/)credentials$/,
  /\.htpasswd$/,
  // Cloud / provider config that often holds keys
  /\.(aws|gcp|azure)\.(config|ya?ml|json)$/,
  // git config can embed tokens in remote URLs
  /\.git\/config$/,
];

export function isSensitivePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return SENSITIVE_PATTERNS.some((re) => re.test(lower));
}

export const SECRET_REDACTION_PATTERNS = [
  /(api[_-]?key|apikey|secret|token|password|passwd|pwd)\s*[:=]\s*['"]?([^\s'"]+)/gi,
  /sk-[A-Za-z0-9]{20,}/g, // OpenAI-style keys
  /xoxb-[A-Za-z0-9-]+/g, // Slack tokens
  /ghp_[A-Za-z0-9]{36,}/g, // GitHub personal access tokens
];

export function redactSecrets(text: string): string {
  let result = text;
  for (const re of SECRET_REDACTION_PATTERNS) {
    result = result.replace(re, (match) => {
      const idx = match.indexOf('=');
      if (idx !== -1) {
        return match.slice(0, idx + 1) + ' [REDACTED]';
      }
      const colon = match.indexOf(':');
      if (colon !== -1) {
        return match.slice(0, colon + 1) + ' [REDACTED]';
      }
      return '[REDACTED]';
    });
  }
  return result;
}
