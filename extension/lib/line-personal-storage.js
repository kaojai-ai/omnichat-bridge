// Extension-origin IndexedDB survives browser restarts. Provider content scripts
// run on website origins and cannot access this database.
function openSessions() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("line-personal-credentials", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sessions");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function sessionTransaction(mode, operation) {
  const database = await openSessions();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction("sessions", mode);
      const request = operation(transaction.objectStore("sessions"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  } finally {
    database.close();
  }
}

function persistentSessionArea() {
  return {
    async get(key) {
      const value = await sessionTransaction("readonly", (store) => store.get(key));
      return { [key]: value };
    },
    set(patch) {
      const [[key, value]] = Object.entries(patch);
      return sessionTransaction("readwrite", (store) => store.put(value, key));
    },
  };
}

export function clearPersonalSessions() {
  return sessionTransaction("readwrite", (store) => store.clear());
}

export async function personalSessionStorage(scope, area = persistentSessionArea()) {
  if (!area) throw new Error("Trusted session storage is unavailable.");
  await area.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  const key = `line_personal_session:${scope}`;
  let values = (await area.get(key))[key] ?? {};
  let writes = Promise.resolve();
  const mutate = (change) => {
    const next = writes.then(async () => {
      const updated = change({ ...values });
      await area.set({ [key]: updated });
      values = updated;
    });
    writes = next.catch(() => {});
    return next;
  };
  return {
    async get(name) { await writes; return values[name]; },
    set: (name, value) => mutate((next) => ({ ...next, [name]: value })),
    delete: (name) => mutate((next) => { delete next[name]; return next; }),
    clear: () => mutate(() => ({})),
    async getAll() { await writes; return { ...values }; },
  };
}

// A verified account can be opened via setup or ?account=. Store explicit
// decisions separately so SDK writes to either credential snapshot cannot
// overwrite them. Before the first decision, honor both legacy pause flags.
export async function accountPaused(id, open = personalSessionStorage) {
  const decision = await (await open("pause:" + id)).get("paused");
  if (typeof decision === "boolean") return decision;
  const scoped = await open(id);
  if (await scoped.get("paused")) return true;
  const setup = await open("setup");
  return await setup.get("recoveryAccount") === id && Boolean(await setup.get("paused"));
}

export async function setAccountPaused(id, paused, open = personalSessionStorage) {
  await (await open("pause:" + id)).set("paused", paused);
}
