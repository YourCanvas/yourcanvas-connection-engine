import { randomUUID } from "node:crypto";
import path from "node:path";
import { addSignedIn, type Account } from "../../src/accounts.ts";
import { loadPackage, type LoadedPackage } from "@yourcanvas/protocol/format";
import { openStore, type Store } from "../../src/store.ts";

type Request = { source: string; name: string; settings?: Record<string, unknown> };

export function signedInAccount(home: string, request: Request): Account {
  const db = openStore(home);
  try {
    return accountIn(db, [loadPackage(path.join(home, "sources", request.source))], request);
  } finally {
    db.close();
  }
}

export function accountIn(db: Store, packages: LoadedPackage[], request: Request, by = "test"): Account {
  const pkg = packages.find((p) => p.source.id === request.source)!;
  return addSignedIn(db, by, pkg, { id: randomUUID(), name: request.name, settings: request.settings ?? {} });
}
