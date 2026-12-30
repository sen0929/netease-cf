// 网易云音乐 EAPI 加密与请求层（纯 WebCrypto，不依赖 node:crypto）
//
// eapi 流程：
//   1. json = JSON.stringify(params)（紧凑、无空格）
//   2. sign = md5("nobody" + apiPath + "use" + json + "md5forencrypt")
//   3. plain = apiPath + "-36cd479b6b5-" + json + "-36cd479b6b5-" + sign
//   4. params = HEX( AES-128-ECB(plain, key="e82ckenh8dichen8") )（PKCS#7 填充）
//   5. POST https://<host>/eapi/...  body: params=<HEX>
// 响应：请求体带 e_r=true 时服务端返回 AES-128-ECB 密文（原始字节），解密后为 JSON
//
// WebCrypto 没有 AES-ECB：用 AES-CBC + 全零 IV 逐块加/解密等价实现 ECB。
import { cryptoMd5 } from '../kugou/crypto.js';

const EAPI_KEY = 'e82ckenh8dichen8';
const EAPI_SEP = '-36cd479b6b5-';
const DEFAULT_HOST = 'interface3.music.163.com';
const ALLOWED_HOSTS = new Set(['interface3.music.163.com', 'interface.music.163.com', 'music.163.com']);
const USER_AGENT = 'okhttp/4.9.1';
const ZERO_IV = new Uint8Array(16);
const encoder = new TextEncoder();

function hexUpper(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0').toUpperCase();
  return out;
}

function pkcs7Pad(bytes) {
  const pad = 16 - (bytes.length % 16);
  const out = new Uint8Array(bytes.length + pad);
  out.set(bytes);
  out.fill(pad, bytes.length);
  return out;
}

function pkcs7Unpad(bytes) {
  if (!bytes.length || bytes.length % 16 !== 0) throw new Error('invalid eapi block length');
  const pad = bytes[bytes.length - 1];
  if (pad < 1 || pad > 16) throw new Error('invalid eapi padding');
  return bytes.subarray(0, bytes.length - pad);
}

/** 通用 AES-ECB 单块变换（支持 16/24/32 字节密钥），WebCrypto 用 AES-CBC + 全零 IV 逐块等价实现 */
export async function aesEcbCryptWithKey(bytes, keyBytes, encrypt) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'AES-CBC' },
    false,
    ['encrypt', 'decrypt']
  );
  const out = new Uint8Array(bytes.length);
  for (let off = 0; off < bytes.length; off += 16) {
    const block = bytes.subarray(off, off + 16);
    if (encrypt) {
      // WebCrypto AES-CBC 一定会做 PKCS#7 填充：16 字节输入 → 32 字节输出，前 16 字节即 E(block)（IV=0）
      const res = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ZERO_IV }, key, block)
      );
      out.set(res.subarray(0, 16), off);
    } else {
      // 解密：构造一个合法填充的尾块（0x01），让 AES-CBC 只返回 D(block)
      const p2 = new Uint8Array(16);
      p2[15] = 0x01;
      const t = new Uint8Array(16);
      for (let i = 0; i < 16; i += 1) t[i] = p2[i] ^ block[i];
      const x = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ZERO_IV }, key, t)
      ).subarray(0, 16); // x = E(p2 ^ block)
      const inp = new Uint8Array(32);
      inp.set(block, 0);
      inp.set(x, 16);
      const res = new Uint8Array(
        await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ZERO_IV }, key, inp)
      );
      out.set(res.subarray(0, 16), off);
    }
  }
  return out;
}

function aesEcbCrypt(bytes, encrypt) {
  return aesEcbCryptWithKey(bytes, encoder.encode(EAPI_KEY), encrypt);
}

/** AES-ECB 加密（PKCS#7 填充），keyBytes 支持 16/24/32 字节 */
export async function aesEcbEncrypt(keyBytes, plaintext) {
  return aesEcbCryptWithKey(pkcs7Pad(plaintext), keyBytes, true);
}

/** AES-ECB 解密（去 PKCS#7 填充），keyBytes 支持 16/24/32 字节 */
export async function aesEcbDecrypt(keyBytes, ciphertext) {
  if (!ciphertext.length || ciphertext.length % 16 !== 0) throw new Error('invalid ecb ciphertext');
  return pkcs7Unpad(await aesEcbCryptWithKey(ciphertext, keyBytes, false));
}

/** 计算 eapi params（大写 HEX） */
export async function eapiEncrypt(apiPath, params) {
  const json = JSON.stringify(params ?? {});
  const sign = cryptoMd5(`nobody${apiPath}use${json}md5forencrypt`);
  const plain = `${apiPath}${EAPI_SEP}${json}${EAPI_SEP}${sign}`;
  const padded = pkcs7Pad(encoder.encode(plain));
  return hexUpper(await aesEcbCrypt(padded, true));
}

/** 解密 eapi 响应体（AES-128-ECB + PKCS#7），返回 UTF-8 字符串 */
export async function eapiDecrypt(bytes) {
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!raw.length || raw.length % 16 !== 0) throw new Error('invalid eapi ciphertext');
  const plain = pkcs7Unpad(await aesEcbCrypt(raw, false));
  return new TextDecoder().decode(plain);
}

/**
 * 发送一次 eapi POST，返回解析后的 JSON。
 * path 形如 /eapi/ad/listening/coin/center/store/sku/exchange/form；apiPath 为对应的 /api/...（签名用）
 * opts.host 可选 interface3.music.163.com（默认）/ interface.music.163.com / music.163.com
 */
export async function eapiPost(path, data, cookie, opts = {}) {
  const host = opts.host ? String(opts.host) : DEFAULT_HOST;
  if (!ALLOWED_HOSTS.has(host)) throw new Error(`unsupported eapi host: ${host}`);
  if (typeof path !== 'string' || !path.startsWith('/eapi/')) throw new Error(`invalid eapi path: ${path}`);
  const apiPath = `/api/${path.slice('/eapi/'.length)}`;
  const params = await eapiEncrypt(apiPath, data ?? {});
  const headers = {
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (cookie) headers.Cookie = cookie;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://${host}${path}`, {
      method: 'POST',
      headers,
      body: `params=${params}`,
      signal: controller.signal,
    });
    const buf =
      typeof res.arrayBuffer === 'function'
        ? new Uint8Array(await res.arrayBuffer())
        : encoder.encode(await res.text());
    // 服务端未加密时直接返回 JSON 文本；加密时为 AES-ECB 原始字节。
    // 注意：AES-ECB 密文首字节可能恰好是 0x7b/0x5b（'{'/'['），不能只看首字节判断，
    // 否则会把密文当明文 JSON 解析失败（实测未登录响应稳定触发）。
    let json;
    const first = buf.length ? buf[0] : 0;
    if (first === 0x7b || first === 0x5b) {
      try {
        json = JSON.parse(new TextDecoder().decode(buf));
      } catch {
        json = undefined;
      }
    }
    if (json === undefined && buf.length && buf.length % 16 === 0) {
      try {
        json = JSON.parse(await eapiDecrypt(buf));
      } catch {
        json = undefined;
      }
    }
    if (json === undefined) {
      const preview = new TextDecoder().decode(buf);
      throw new Error(`非 JSON 响应（HTTP ${res.status}）: ${preview.slice(0, 120)}`);
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.body = json;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}
