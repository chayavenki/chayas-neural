import { getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { getAuth, type Auth } from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
  type Timestamp,
} from "firebase/firestore";
import defaultAppletConfig from "../firebase-applet-config.json";

type FirebaseClientConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  messagingSenderId?: string;
  firestoreDatabaseId?: string;
};

export type AppUserRecord = {
  uid: string;
  displayName: string;
  email: string;
  role: "admin" | "user";
  status: "pending" | "approved" | "denied";
  createdAtMs: number;
  decidedAtMs: number;
};

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedDb: Firestore | null = null;
let connectionTested = false;

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const auth = cachedAuth;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function resolveFirebaseConfig(): Promise<FirebaseClientConfig | null> {
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    if (response.ok) {
      const result = (await response.json()) as { firebaseConfig?: FirebaseClientConfig | null };
      if (result.firebaseConfig) return result.firebaseConfig;
    }
  } catch {
    // Fall through to bundled firebase-applet-config.json
  }
  if (defaultAppletConfig?.projectId && defaultAppletConfig?.apiKey) {
    return defaultAppletConfig;
  }
  return null;
}

export async function initializeFirebaseAuth(): Promise<Auth | null> {
  if (cachedAuth) return cachedAuth;
  const config = await resolveFirebaseConfig();
  if (!config) return null;
  const app = getApps().find((candidate) => candidate.name === "chayas")
    ?? initializeApp(config, "chayas");
  cachedApp = app;
  cachedAuth = getAuth(app);
  const databaseId = config.firestoreDatabaseId || defaultAppletConfig.firestoreDatabaseId;
  cachedDb = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  if (!connectionTested) {
    connectionTested = true;
    void getDocFromServer(doc(cachedDb, "test", "connection")).catch((error) => {
      if (error instanceof Error && error.message.includes("the client is offline")) {
        console.error("Please check your Firebase configuration.");
      }
    });
  }
  return cachedAuth;
}

function toTimestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (value && typeof value === "object" && "toMillis" in value && typeof (value as Timestamp).toMillis === "function") {
    return (value as Timestamp).toMillis();
  }
  return 0;
}

export async function listAppUsersClient(): Promise<AppUserRecord[]> {
  await initializeFirebaseAuth();
  const db = cachedDb;
  const uid = cachedAuth?.currentUser?.uid;
  if (!db || !uid) throw new Error("Sign in as Admin to load access requests.");
  const path = "appUsers";
  try {
    const snap = await getDocs(query(collection(db, "appUsers"), limit(100)));
    return snap.docs.map((item): AppUserRecord => {
      const data = item.data();
      const status: AppUserRecord["status"] = data.status === "approved" || data.status === "denied" ? data.status : "pending";
      const role: AppUserRecord["role"] = data.role === "admin" ? "admin" : "user";
      return {
        uid: item.id,
        displayName: typeof data.displayName === "string" ? data.displayName : (typeof data.name === "string" ? data.name : "—"),
        email: typeof data.email === "string" ? data.email : "—",
        role,
        status,
        createdAtMs: toTimestampMs(data.createdAt ?? data.createdAtMs),
        decidedAtMs: toTimestampMs(data.decidedAt ?? data.decidedAtMs),
      };
    }).sort((left, right) => right.createdAtMs - left.createdAtMs);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function decideAppUserClient(uid: string, decision: "approved" | "denied"): Promise<void> {
  await initializeFirebaseAuth();
  const db = cachedDb;
  const adminUid = cachedAuth?.currentUser?.uid;
  if (!db || !adminUid) throw new Error("Sign in as Admin to manage access requests.");
  const path = `appUsers/${uid}`;
  try {
    await updateDoc(doc(db, "appUsers", uid), {
      status: decision,
      decidedBy: adminUid,
      decidedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

async function hashModelId(instrumentKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(instrumentKey);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function flattenModelStateForFirestore(state: unknown): unknown {
  if (!state || typeof state !== "object") return state;
  const record = state as Record<string, unknown>;
  if (Array.isArray(record.firstLayer) && record.firstLayer.every((row) => Array.isArray(row))) {
    return {
      ...record,
      firstLayer: (record.firstLayer as number[][]).flat(),
    };
  }
  return state;
}

function restoreModelStateFromFirestore(state: unknown): unknown {
  if (!state || typeof state !== "object") return state;
  const record = state as Record<string, unknown>;
  if (
    Array.isArray(record.firstLayer) &&
    record.firstLayer.length === 32 &&
    record.firstLayer.every((value) => typeof value === "number")
  ) {
    const flat = record.firstLayer as number[];
    const matrix: number[][] = [];
    for (let i = 0; i < 8; i += 1) {
      matrix.push(flat.slice(i * 4, i * 4 + 4));
    }
    return {
      ...record,
      firstLayer: matrix,
    };
  }
  return state;
}

export async function loadModelStateClient(instrumentKey: string): Promise<unknown | null> {
  await initializeFirebaseAuth();
  const uid = cachedAuth?.currentUser?.uid;
  const db = cachedDb;
  if (!uid || !db) return null;
  const modelId = await hashModelId(instrumentKey);
  const path = `users/${uid}/models/${modelId}`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "models", modelId));
    return snap.exists() ? restoreModelStateFromFirestore(snap.data().state ?? null) : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveModelStateClient(instrumentKey: string, state: unknown): Promise<void> {
  await initializeFirebaseAuth();
  const uid = cachedAuth?.currentUser?.uid;
  const db = cachedDb;
  if (!uid || !db) throw new Error("Sign in to save model checkpoints.");
  const modelId = await hashModelId(instrumentKey);
  const path = `users/${uid}/models/${modelId}`;
  try {
    await setDoc(doc(db, "users", uid, "models", modelId), {
      instrumentKey: instrumentKey.slice(0, 200),
      state: flattenModelStateForFirestore(state),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function getFirebaseApp(): FirebaseApp | null {
  return cachedApp;
}
