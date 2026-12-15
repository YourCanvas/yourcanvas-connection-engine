import type { Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { WEBMAIL_PACKAGE } from "./actions.ts";

export async function signedIn(webmail: Webmail, home: string, account: Account, user: { email: string; password: string }): Promise<void> {
  const res = await fetch(`${webmail.origin}/login`, {
    method: "POST", body: new URLSearchParams({ username: user.email, password: user.password }), redirect: "manual",
  });
  const sid = /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles.task(account, loadPackage(WEBMAIL_PACKAGE), async (held) => {
    await (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin, expires: Date.now() / 1000 + 3600 }]);
  });
  await profiles.close();
  db.close();
}
