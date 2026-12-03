// ruleid: hades.js.weak-cipher
crypto.createCipher("aes-128-ecb", k);
// ruleid: hades.js.weak-cipher
const c = crypto.createDecipher("aes-128-cbc", k);
// ok: hades.js.weak-cipher
const g = crypto.createCipheriv("aes-256-gcm", k, iv);
