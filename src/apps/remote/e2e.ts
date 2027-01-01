/**
 * 远程控制端到端加密（E2E）。
 *
 * 中继只负责配对与转发：配对成功后两端各自生成临时 ECDH P-256 密钥，经中继交换公钥
 * （e2e-hello），在本地导出会话密钥（HKDF-SHA256 → AES-256-GCM）。此后所有对端层消息
 * （屏幕帧 / 输入 / 剪贴板 / 文件传输）都加密成 `{type:"enc", iv, ct}` 再由中继转发，
 * 中继与被控端/控制端之外的任何一跳都只看得到密文。
 *
 * SAS：两端按相同规则算出的 9 位数字指纹（xxx xxx xxx），人工比对一致即可确认没有中间人。
 */

const HKDF_INFO = "zbt-remote-e2e-v1";

function subtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c || !c.subtle) throw new Error("当前环境不支持 WebCrypto，无法启用端到端加密");
  return c.subtle;
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(text.length * 3);
  const view = new Uint8Array(buf);
  const { written } = new TextEncoder().encodeInto(text, view);
  return written === view.length ? view : view.slice(0, written);
}

export function bytesToB64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let raw = "";
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    raw += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(raw);
}

export function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const raw = atob(b64);
  const buf = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export interface E2EKeyPair {
  privateKey: CryptoKey;
  publicKeyB64: string;
}

export interface E2ESession {
  key: CryptoKey;
  /** 两端一致的 9 位校验码，人工核对防中间人 */
  sas: string;
}

/** 生成一对临时 ECDH P-256 密钥，公钥按未压缩点原始字节（65 字节）base64 编码 */
export async function createKeyPair(): Promise<E2EKeyPair> {
  const pair = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const raw = await subtle().exportKey("raw", pair.publicKey);
  return { privateKey: pair.privateKey, publicKeyB64: bytesToB64(raw) };
}

/** SAS：对两把公钥排序后做 SHA-256，取前 4 字节转成 9 位数字（两端必然一致） */
export async function sasCode(pubA: string, pubB: string): Promise<string> {
  const ordered = [pubA, pubB].sort().join("|");
  const digest = new Uint8Array(await subtle().digest("SHA-256", utf8(ordered)));
  const n = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  const digits = String(n % 1_000_000_000).padStart(9, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
}

/** 用自己的私钥 + 对端公钥 + 会话 ID 导出 AES-256-GCM 会话密钥 */
export async function deriveSession(own: E2EKeyPair, peerPublicB64: string, sessionId: string): Promise<E2ESession> {
  const peerRaw = b64ToBytes(peerPublicB64);
  const peerKey = await subtle().importKey("raw", peerRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await subtle().deriveBits({ name: "ECDH", public: peerKey }, own.privateKey, 256);
  const hkdfKey = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: utf8(sessionId), info: utf8(HKDF_INFO) },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const sas = await sasCode(own.publicKeyB64, peerPublicB64);
  return { key, sas };
}

function sessionAad(sessionId: string): Uint8Array<ArrayBuffer> {
  return utf8(`zbt-remote-e2e:${sessionId}`);
}

/** 加密一条 JSON 消息 → {iv, ct}（均 base64；AAD 绑定 sessionId） */
export async function encryptJson(key: CryptoKey, sessionId: string, payload: unknown): Promise<{ iv: string; ct: string }> {
  const iv = new Uint8Array(new ArrayBuffer(12));
  globalThis.crypto.getRandomValues(iv);
  const plain = utf8(JSON.stringify(payload));
  const ct = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: sessionAad(sessionId) }, key, plain);
  return { iv: bytesToB64(iv), ct: bytesToB64(ct) };
}

/** 解密 `{iv, ct}` → JSON；密文被篡改 / 会话不匹配会抛出 */
export async function decryptJson<T = unknown>(key: CryptoKey, sessionId: string, ivB64: string, ctB64: string): Promise<T> {
  const iv = b64ToBytes(ivB64);
  const ct = b64ToBytes(ctB64);
  const plain = await subtle().decrypt(
    { name: "AES-GCM", iv, additionalData: sessionAad(sessionId) },
    key,
    ct,
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
