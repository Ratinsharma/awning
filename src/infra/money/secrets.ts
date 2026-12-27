import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
/** Envelope-encryption interface + local AES-256-GCM impl from env key.
 *  Production: swap key source for KMS/Vault (deferred, no KMS available here). */
export interface SecretBox { encrypt(plain:string):string; decrypt(blob:string):string }
export function aesGcmBox(keyB64:string): SecretBox {
  const key=Buffer.from(keyB64,"base64");
  if(key.length!==32) throw new Error("AWNING_SECRETS_KEY must be base64 32 bytes");
  return {
    encrypt(plain){ const iv=randomBytes(12); const c=createCipheriv("aes-256-gcm",key,iv);
      const enc=Buffer.concat([c.update(plain,"utf8"),c.final()]);
      return ["v1",iv.toString("base64"),c.getAuthTag().toString("base64"),enc.toString("base64")].join("."); },
    decrypt(blob){ const [v,iv,tag,data]=blob.split("."); if(v!=="v1") throw new Error("secret version");
      const d=createDecipheriv("aes-256-gcm",key,Buffer.from(iv,"base64"));
      d.setAuthTag(Buffer.from(tag,"base64"));
      return Buffer.concat([d.update(Buffer.from(data,"base64")),d.final()]).toString("utf8"); },
  };
}
export function secretBoxFromEnv(env:Record<string,string|undefined>=process.env): SecretBox|null {
  return env.AWNING_SECRETS_KEY ? aesGcmBox(env.AWNING_SECRETS_KEY) : null;
}
