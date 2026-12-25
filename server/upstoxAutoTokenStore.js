import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

function deriveKey(secret) {
  if (!Buffer.isBuffer(secret) || secret.length < 32) {
    throw new Error("APP_SESSION_SECRET must be configured before storing an Upstox token.");
  }
  return createHash("sha256").update("chayas-upstox-auto-token:v1:").update(secret).digest();
}

function encryptToken(token, uid, userId, secret) {
  const key = deriveKey(secret);
  const iv = randomBytes(12);
  const aad = Buffer.from(`upstox-auto-token:v1:${uid}:${userId}`);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: encrypted.toString("base64url"),
  };
}

function decryptToken(record, uid, userId, secret) {
  if (!record || record.version !== 1 || typeof record.iv !== "string"
    || typeof record.tag !== "string" || typeof record.ciphertext !== "string") return null;
  try {
    const key = deriveKey(secret);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "base64url"));
    decipher.setAAD(Buffer.from(`upstox-auto-token:v1:${uid}:${userId}`));
    decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(record.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

export async function saveEncryptedUpstoxToken(db, uid, userId, token, expiresAt, secret) {
  if (!uid || !userId || typeof token !== "string" || token.length < 20
    || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new Error("Refusing to persist an invalid or expired Upstox token.");
  }
  const encryptedToken = encryptToken(token, uid, userId, secret);
  await db.collection("upstoxAutoTokens").doc(uid).set({
    version: 1,
    ownerUid: uid,
    userId,
    encryptedToken,
    expiresAt,
    updatedAt: Date.now(),
  });
}

export async function loadEncryptedUpstoxToken(db, uid, secret) {
  if (!uid) return null;
  const snapshot = await db.collection("upstoxAutoTokens").doc(uid).get();
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (data?.version !== 1 || data.ownerUid !== uid || typeof data.userId !== "string"
    || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) return null;
  const token = decryptToken(data.encryptedToken, uid, data.userId, secret);
  return token && token.length >= 20
    ? { token, userId: data.userId, expiresAt: data.expiresAt }
    : null;
}

export async function deleteEncryptedUpstoxToken(db, uid) {
  if (uid) await db.collection("upstoxAutoTokens").doc(uid).delete();
}
