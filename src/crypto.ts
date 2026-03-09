import { constants, privateDecrypt } from 'node:crypto';

const RSA_PRIVATE_KEY_B64 = process.env.RSA_PRIVATE_KEY ?? '';

let privateKeyPem: string | null = null;

function getPrivateKey(): string {
  if (privateKeyPem) return privateKeyPem;
  if (!RSA_PRIVATE_KEY_B64) {
    throw new Error('RSA_PRIVATE_KEY environment variable is not set');
  }
  privateKeyPem = Buffer.from(RSA_PRIVATE_KEY_B64, 'base64').toString('utf-8');
  return privateKeyPem;
}

export function decryptRsa(encryptedBase64: string): string {
  return privateDecrypt(
    {
      key: getPrivateKey(),
      oaepHash: 'sha1',
      padding: constants.RSA_PKCS1_OAEP_PADDING,
    },
    Buffer.from(encryptedBase64, 'base64'),
  ).toString('utf-8');
}
