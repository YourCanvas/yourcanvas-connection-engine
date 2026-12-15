import { parseArgs } from "node:util";
import { startWebmail, WEBMAIL_USERS } from "./server.ts";

const { values } = parseArgs({ options: { port: { type: "string" }, host: { type: "string" } } });
const webmail = await startWebmail({ port: values.port ? Number(values.port) : 0, host: values.host });

console.log(`Webmail at ${webmail.origin}`);
for (const user of WEBMAIL_USERS) console.log(`  user ${user.email}  password ${user.password}`);
console.log(`Switches: POST ${webmail.origin}/__control/<name> with a JSON array of arguments, for example`);
console.log(`  curl -X POST ${webmail.origin}/__control/setChallenge -d '[true]'`);
console.log(`  (${Object.keys(webmail.control).join(", ")})`);
console.log("Ctrl-C stops it.");

process.once("SIGINT", () => void webmail.close().then(() => process.exit(0)));
