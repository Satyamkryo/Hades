/**
 * Known secret key formats, best-effort single-line patterns.
 *
 * Each pattern is anchored on a fixed prefix so matching stays linear in the
 * input length (no nested quantifiers). All are global for `String.replace`.
 */
export const GITHUB_FINE_GRAINED_PAT =
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g;
export const GITHUB_TOKEN_PAT = /\bgh[pousr]_[A-Za-z0-9]{20,}/g;
export const AWS_ACCESS_KEY_ID_PAT = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;
export const OPENAI_STYLE_KEY_PAT = /\bsk-[A-Za-z0-9_-]{20,}/g;
export const SLACK_TOKEN_PAT = /\bxox[abposr]-[A-Za-z0-9-]{10,}/g;
export const STRIPE_LIVE_KEY_PAT = /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g;
export const GOOGLE_API_KEY_PAT = /\bAIza[0-9A-Za-z_-]{35}\b/g;
export const NPM_TOKEN_PAT = /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g;
export const GITLAB_PAT_PAT = /\bglpat-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]{1,64}){0,2}(?![A-Za-z0-9_-])/g;
export const PYPI_TOKEN_PAT = /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
export const SENDGRID_KEY_PAT = /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

/** The eleven known key-format families, in a fixed order. */
export const KNOWN_KEY_FORMATS: readonly RegExp[] = [
  GITHUB_FINE_GRAINED_PAT,
  GITHUB_TOKEN_PAT,
  AWS_ACCESS_KEY_ID_PAT,
  OPENAI_STYLE_KEY_PAT,
  SLACK_TOKEN_PAT,
  STRIPE_LIVE_KEY_PAT,
  GOOGLE_API_KEY_PAT,
  NPM_TOKEN_PAT,
  GITLAB_PAT_PAT,
  PYPI_TOKEN_PAT,
  SENDGRID_KEY_PAT,
];

/** Starts a private-key block. Non-global: used with `RegExp.test`. */
export const BEGIN_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
/** Ends a private-key block. Non-global: used with `RegExp.test`. */
export const END_PRIVATE_KEY = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
/**
 * A line of key material directly above a lone END line: a base64 body line of
 * 16+ characters or a PEM header such as `Proc-Type: 4,ENCRYPTED`.
 * Test against the line without its trailing `\r`.
 */
export const KEY_MATERIAL_LINE =
  /^(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info): .*)$/;
