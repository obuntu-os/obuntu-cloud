// Pure Post-Quantum Cryptography (NIST FIPS 203 ML-KEM-768 + FIPS 204 ML-DSA-65)
// Runs natively in Cloudflare Workers V8 isolates and Node 22+ with zero native bindings.
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { b64, randomBytes, unb64, unwrapKey, utf8, wrapKey } from "./crypto.ts";
import type { Ctx } from "./types.ts";

export const PQ_SIG_ALG = "ML-DSA-65";
export const PQ_ENC_ALG = "ML-KEM-768+AES-256-GCM";

export interface PqEnvelope {
  alg: typeof PQ_ENC_ALG;
  kem_ciphertext: string;
  iv: string;
  ciphertext: string;
}

export function pqSigningKeygen(): { pubB64: string; privBytes: Uint8Array } {
  const { publicKey, secretKey } = ml_dsa65.keygen(randomBytes(32));
  return { pubB64: b64(publicKey), privBytes: secretKey };
}

export function pqSign(privBytes: Uint8Array, data: Uint8Array): string {
  return b64(ml_dsa65.sign(data, privBytes));
}

export function pqVerify(pubB64: string, sigB64: string, data: Uint8Array): boolean {
  try {
    return ml_dsa65.verify(unb64(sigB64), data, unb64(pubB64));
  } catch {
    return false;
  }
}

export function pqKemKeygen(): { pubB64: string; secretB64: string; secretBytes: Uint8Array } {
  const { publicKey, secretKey } = ml_kem768.keygen(randomBytes(64));
  return { pubB64: b64(publicKey), secretB64: b64(secretKey), secretBytes: secretKey };
}

/** Pure post-quantum envelope encryption: ML-KEM-768 key encapsulation + AES-256-GCM. */
export async function pqEncrypt(recipientPubB64: string, plaintext: Uint8Array): Promise<PqEnvelope> {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(unb64(recipientPubB64));
  const iv = randomBytes(12);
  const aesKey = await crypto.subtle.importKey("raw", sharedSecret as BufferSource, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource, additionalData: utf8(PQ_ENC_ALG) as BufferSource }, aesKey, plaintext as BufferSource));
  return { alg: PQ_ENC_ALG, kem_ciphertext: b64(cipherText), iv: b64(iv), ciphertext: b64(sealed) };
}

export async function pqDecrypt(secretBytes: Uint8Array, env: PqEnvelope): Promise<Uint8Array> {
  if (env.alg !== PQ_ENC_ALG) throw new Error("unsupported pq envelope algorithm");
  const sharedSecret = ml_kem768.decapsulate(unb64(env.kem_ciphertext), secretBytes);
  const aesKey = await crypto.subtle.importKey("raw", sharedSecret as BufferSource, "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(env.iv) as BufferSource, additionalData: utf8(PQ_ENC_ALG) as BufferSource },
    aesKey,
    unb64(env.ciphertext) as BufferSource,
  ));
}

/** Ensure a tenant has a wrapped ML-DSA-65 signing keypair, provisioning one lazily if absent. */
export async function ensureTenantPqKey(ctx: Ctx, tenantId: string): Promise<{ pubB64: string; privBytes: Uint8Array }> {
  const row = await ctx.env.DB.prepare("SELECT pq_pub, pq_priv FROM tenants WHERE id=?")
    .bind(tenantId).first<{ pq_pub: string | null; pq_priv: string | null }>();
  if (row?.pq_pub && row?.pq_priv) {
    return { pubB64: row.pq_pub, privBytes: await unwrapKey(ctx.env.MASTER_KEY, row.pq_priv, `${tenantId}:pq`) };
  }
  const kp = pqSigningKeygen();
  const wrapped = await wrapKey(ctx.env.MASTER_KEY, kp.privBytes, `${tenantId}:pq`);
  await ctx.env.DB.prepare("UPDATE tenants SET pq_pub=?, pq_priv=? WHERE id=?").bind(kp.pubB64, wrapped, tenantId).run();
  return kp;
}
