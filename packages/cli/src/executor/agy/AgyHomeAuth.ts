// AGY selects the unified store by the presence of the session marker.
// Publish it last. Keyring logins may have only the marker, without a token file.
// Detached HOME cleanup must recognize exactly the same shared login names.
export const AGY_LOGIN_FILES: readonly string[] = [
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'antigravity-oauth-token-unified-session',
];
