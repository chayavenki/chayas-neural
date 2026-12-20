function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === "string") return { stringValue: value };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(encodeValue) } };
  }
  if (typeof value === "object") {
    const fields = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) fields[key] = encodeValue(item);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

function decodeValue(value) {
  if (!value || typeof value !== "object") return null;
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return Boolean(value.booleanValue);
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("stringValue" in value) return String(value.stringValue);
  if ("timestampValue" in value) return String(value.timestampValue);
  if ("arrayValue" in value) {
    return Array.isArray(value.arrayValue?.values)
      ? value.arrayValue.values.map(decodeValue)
      : [];
  }
  if ("mapValue" in value) {
    const out = {};
    for (const [key, item] of Object.entries(value.mapValue?.fields ?? {})) {
      out[key] = decodeValue(item);
    }
    return out;
  }
  return null;
}

function decodeDocument(doc) {
  const fields = doc?.fields ?? {};
  const data = {};
  for (const [key, item] of Object.entries(fields)) {
    data[key] = decodeValue(item);
  }
  const id = typeof doc?.name === "string" ? doc.name.split("/").pop() : "";
  return { id, data };
}

function baseDocumentsUrl(config) {
  const projectId = config?.projectId;
  const databaseId = config?.firestoreDatabaseId || "(default)";
  if (!projectId) {
    const error = new Error("Firebase projectId is not configured.");
    error.status = 503;
    throw error;
  }
  return {
    projectId,
    databaseId,
    rootName: `projects/${projectId}/databases/${databaseId}/documents`,
    rootUrl: `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`,
  };
}

function sanitizeDocPath(docPath) {
  return String(docPath)
    .replace(/^\/+/, "")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function firestoreFetch(url, idToken, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${idToken}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => null);
  return { response, payload };
}

export async function fsGetDoc(config, idToken, docPath) {
  const { rootUrl } = baseDocumentsUrl(config);
  const { response, payload } = await firestoreFetch(
    `${rootUrl}/${sanitizeDocPath(docPath)}`,
    idToken,
    { method: "GET" },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    const message = payload?.error?.message || `Firestore read failed (${response.status}).`;
    const error = new Error(message);
    error.status = response.status === 403 ? 403 : 502;
    throw error;
  }
  return decodeDocument(payload).data;
}

export async function fsListCollection(config, idToken, collectionPath, pageSize = 100) {
  const { rootUrl } = baseDocumentsUrl(config);
  const limit = Math.max(1, Math.min(200, Number(pageSize) || 100));
  const { response, payload } = await firestoreFetch(
    `${rootUrl}/${sanitizeDocPath(collectionPath)}?pageSize=${limit}`,
    idToken,
    { method: "GET" },
  );
  if (response.status === 404) return [];
  if (!response.ok) {
    const message = payload?.error?.message || `Firestore list failed (${response.status}).`;
    const error = new Error(message);
    error.status = response.status === 403 ? 403 : 502;
    throw error;
  }
  const docs = Array.isArray(payload?.documents) ? payload.documents : [];
  return docs.map(decodeDocument);
}

export async function fsCommitWrite(config, idToken, docPath, fields, options = {}) {
  const { rootName, rootUrl } = baseDocumentsUrl(config);
  const cleanPath = String(docPath).replace(/^\/+/, "");
  const encodedFields = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (value !== undefined) encodedFields[key] = encodeValue(value);
  }
  const write = {
    update: {
      name: `${rootName}/${cleanPath}`,
      fields: encodedFields,
    },
  };
  if (Array.isArray(options.updateMaskFields) && options.updateMaskFields.length > 0) {
    write.updateMask = { fieldPaths: options.updateMaskFields };
  }
  if (Array.isArray(options.serverTimestampFields) && options.serverTimestampFields.length > 0) {
    write.updateTransforms = options.serverTimestampFields.map((fieldPath) => ({
      fieldPath,
      setToServerValue: "REQUEST_TIME",
    }));
  }
  if (typeof options.preconditionExists === "boolean") {
    write.currentDocument = { exists: options.preconditionExists };
  }

  const { response, payload } = await firestoreFetch(
    `${rootUrl}:commit`,
    idToken,
    {
      method: "POST",
      body: JSON.stringify({ writes: [write] }),
    },
  );
  if (!response.ok) {
    const statusCode = payload?.error?.status;
    const message = payload?.error?.message || `Firestore write failed (${response.status}).`;
    const error = new Error(message);
    error.code = statusCode;
    error.status = response.status === 403 ? 403 : statusCode === "ALREADY_EXISTS" || statusCode === "FAILED_PRECONDITION" ? 409 : 502;
    throw error;
  }
  return payload;
}
