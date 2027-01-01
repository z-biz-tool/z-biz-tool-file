import { describe, expect, it } from "vitest";
import { createKeyPair, decryptJson, deriveSession, encryptJson, sasCode } from "../src/apps/remote/e2e";

describe("remote E2E 端到端加密", () => {
  it("两端各自派生相同会话密钥，密文可互解且不含明文", async () => {
    const a = await createKeyPair();
    const b = await createKeyPair();
    const sessionId = "s-test-001";
    const sa = await deriveSession(a, b.publicKeyB64, sessionId);
    const sb = await deriveSession(b, a.publicKeyB64, sessionId);
    expect(sa.sas).toBe(sb.sas);
    expect(sa.sas).toMatch(/^\d{3} \d{3} \d{3}$/);

    const payload = { type: "input", event: { kind: "key", code: "KeyA", down: true } };
    const env = await encryptJson(sa.key, sessionId, payload);
    expect(env.iv).toBeTruthy();
    expect(env.ct).not.toContain("KeyA");
    const plain = await decryptJson<Record<string, unknown>>(sb.key, sessionId, env.iv, env.ct);
    expect(plain).toEqual(payload);
  });

  it("不同会话 ID 派生不同密钥；AAD 绑定会话 ID", async () => {
    const a = await createKeyPair();
    const b = await createKeyPair();
    const sa = await deriveSession(a, b.publicKeyB64, "s-1");
    const sbOther = await deriveSession(b, a.publicKeyB64, "s-2");
    const env = await encryptJson(sa.key, "s-1", { type: "frame", b64: "xx" });
    await expect(decryptJson(sbOther.key, "s-2", env.iv, env.ct)).rejects.toBeTruthy();

    // 同一把密钥、换 sessionId（AAD 不一致）同样解不开
    const sbSame = await deriveSession(b, a.publicKeyB64, "s-1");
    await expect(decryptJson(sbSame.key, "s-other", env.iv, env.ct)).rejects.toBeTruthy();
  });

  it("密文被篡改时解密失败", async () => {
    const a = await createKeyPair();
    const b = await createKeyPair();
    const sa = await deriveSession(a, b.publicKeyB64, "s-tamper");
    const sb = await deriveSession(b, a.publicKeyB64, "s-tamper");
    const env = await encryptJson(sa.key, "s-tamper", { type: "input" });
    const last = env.ct[env.ct.length - 1];
    const tampered = env.ct.slice(0, -1) + (last === "A" ? "B" : "A");
    await expect(decryptJson(sb.key, "s-tamper", env.iv, tampered)).rejects.toBeTruthy();
  });

  it("SAS 校验码与公钥顺序无关、随公钥变化", async () => {
    expect(await sasCode("pubA", "pubB")).toBe(await sasCode("pubB", "pubA"));
    expect(await sasCode("pubA", "pubB")).not.toBe(await sasCode("pubA", "pubC"));
  });
});
