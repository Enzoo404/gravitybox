import {
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  SystemKeychainAdapter,
  encodeKeychainOauthPayload,
  getAntigravityKeychainAccount,
} from '../../dist/account-keychain.js';

/**
 * Test-only helper mirroring production account-switch keychain writes
 * (`encodeKeychainOauthPayload` + `keychain.writePassword`).
 */
export async function syncAccountToKeychain(acc, keychain = new SystemKeychainAdapter()) {
  const encoding = keychain.payloadEncoding ?? 'go-keyring-base64';
  await keychain.writePassword(
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    getAntigravityKeychainAccount(acc),
    encodeKeychainOauthPayload(acc, encoding),
  );
}
