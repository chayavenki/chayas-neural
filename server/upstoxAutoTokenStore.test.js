import test from "node:test";
import assert from "node:assert/strict";
import {
  loadEncryptedUpstoxToken,
  saveEncryptedUpstoxToken,
  deleteEncryptedUpstoxToken,
} from "./upstoxAutoTokenStore.js";

function fakeFirestore() {
  const docs = new Map();
  return {
    docs,
    collection(name) {
      assert.equal(name, "upstoxAutoTokens");
      return {
        doc(uid) {
          return {
            async set(value) { docs.set(uid, structuredClone(value)); },
            async get() {
              const value = docs.get(uid);
              return { exists: Boolean(value), data: () => structuredClone(value) };
            },
            async delete() { docs.delete(uid); },
          };
        },
      };
    },
  };
}

test("encrypted Upstox tokens persist and load only for their owner UID", async () => {
  const db = fakeFirestore();
  const secret = Buffer.alloc(32, 7);
  const expiresAt = Date.now() + 60_000;
  await saveEncryptedUpstoxToken(db, "firebase-uid-a", "UCC123", "token-value-that-is-long-enough", expiresAt, secret);
  const stored = db.docs.get("firebase-uid-a");
  assert.equal(JSON.stringify(stored).includes("token-value-that-is-long-enough"), false);
  assert.equal((await loadEncryptedUpstoxToken(db, "firebase-uid-a", secret)).token, "token-value-that-is-long-enough");
  assert.equal(await loadEncryptedUpstoxToken(db, "firebase-uid-b", secret), null);
});

test("encrypted Upstox tokens cannot be decrypted with a different session secret", async () => {
  const db = fakeFirestore();
  const expiresAt = Date.now() + 60_000;
  await saveEncryptedUpstoxToken(db, "firebase-uid-a", "UCC123", "token-value-that-is-long-enough", expiresAt, Buffer.alloc(32, 1));
  assert.equal(await loadEncryptedUpstoxToken(db, "firebase-uid-a", Buffer.alloc(32, 2)), null);
});

test("expired Upstox tokens are not loaded", async () => {
  const db = fakeFirestore();
  await saveEncryptedUpstoxToken(db, "firebase-uid-a", "UCC123", "token-value-that-is-long-enough", Date.now() + 60_000, Buffer.alloc(32, 3));
  db.docs.get("firebase-uid-a").expiresAt = Date.now() - 1;
  assert.equal(await loadEncryptedUpstoxToken(db, "firebase-uid-a", Buffer.alloc(32, 3)), null);
});

test("Upstox token records can be deleted", async () => {
  const db = fakeFirestore();
  await saveEncryptedUpstoxToken(db, "firebase-uid-a", "UCC123", "token-value-that-is-long-enough", Date.now() + 60_000, Buffer.alloc(32, 4));
  await deleteEncryptedUpstoxToken(db, "firebase-uid-a");
  assert.equal(await loadEncryptedUpstoxToken(db, "firebase-uid-a", Buffer.alloc(32, 4)), null);
});
