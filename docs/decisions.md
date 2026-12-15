# What is decided

The owner's decisions and the alternatives turned down, with who made them and when. "The coordinator" decided for the
owner. Reopening a decision is the owner's call: surface the conflict. A new decision goes in as "Proposed", with its
reason, until the owner confirms it.

## The product around the engine

- Two engines: this connection engine and an assistant engine; the supervisor on the host starts their machines, holds
  the keys, the devices and the saved logins, and is the front door. The app is only a client (owner, 20 November 2026).
- The roads to a site, in order: an open address, then the site's own MCP server when signing in is enough, then the
  engine's browser on the person's own session, developer-key APIs last; all behind the same approval (owner,
  20 November and 6 December 2026). Built in part: MCP servers exist.
- The assistant is the vendor's harness, unmodified, given tools over MCP: the engine holds no model, and the agent
  never holds the cookies (owner, 20 November 2026).
- The engine is a service with an API and no screen of its own, on Linux, Intel and ARM; no Intel Macs (owner,
  20 November 2026).
- Licence: the engine is AGPL-3.0-or-later with the app-store and extensions permissions, a `NOTICE` and the DCO; the
  source format and source packages are MIT (owner, 20 and 24 November 2026).
- One format, one way: no compatibility shims before go-live; the store is the exception (owner, 21 and 30 November
  and 7 December 2026); the engine keeps its last readable copy of a source a new bundle skips only for its format
  (owner, 7 December 2026, built 8 December 2026); the home takes every protocol from `OLDEST_PROTOCOL` to `PROTOCOL`
  (owner, 7 December 2026).

- No code for one source in the engine. A source that does not work with the engine as it is makes the engine gain
  a general capability, built to the relevant spec (MCP, OAuth, HTTP) and usable by any source; what is particular
  to a source lives only in its package. Every MCP server offers all its tools unless one must be left out (owner,
  10 December 2026).

## Sessions and sign-in

- The browser runs in the engine machine on a virtual display the person sees and controls; always windowed, never
  windowless (owner, 20 November 2026).
- Sign-in happens with no automation attached; the same profile then reopens under automation (owner, 20 November 2026).
- No cookie import, no disguise, no solving of robot checks; the "automated" signal stays on during runs (owner,
  20 November 2026).
- A profile is the device's identity towards a site: one per account, kept, never wiped lightly or copied between
  environments (owner, 20 November 2026). Sources that share a sign-in (`source.signIn`, Google's) do not share a
  profile (owner, 7 December 2026).
- A sign-in is scarce: one guided fill per expired session, then the engine asks the person; nothing pokes at a site's
  sign-in (owner, 20 November 2026; coordinator, 25 November 2026).
- The view takes a paste: one line of the person's clipboard, typed as key events and never logged; the display's
  clipboard stays off both ways (owner, 21 November 2026).
- The view: one Xvnc display per open profile, noVNC served by the engine, a one-time link bound to one profile and one
  device; no TCP port per display, no window manager (owner, 21 November 2026).
- The view draws only the display; the client draws every control (coordinator, 24 November 2026).
- The sign-in window is the site alone (owner, 9 December 2026): Chromium opens it with `--app`, no tabs, address bar
  or menu, and the image's managed policy refuses its own pages (`chrome://`, DevTools' pages), files, page source,
  downloads and private or guest windows, in sign-ins and runs alike. The header's address comes from the session
  files (`Apps_` for that window). Turned down: `DeveloperToolsAvailability`, which also shuts the debugging protocol
  the runs are driven through. Open: Chromium still opens a full window of its own for Ctrl+N, T, O, H, J and
  Shift+O, and for a site's new tab; no policy or launch flag turns that off. Such a window shows its browser pages
  as blocked, reaches only the source's addresses, and is gone at the next launch.
- An account is written only when its first sign-in's check passes, named by what its `account` field read; until then
  it is in no list, event, token or log line (owner, 28 November 2026).
- A new sign-in has no guided fill; an existing account signs in again keeping its name (owner, 28 November 2026).
- A site that shows its account's name on none of its pages (WhatsApp Web) names it once at sign-in: the engine clicks
  its `accountOpen` steps and reads the name there; later pages are checked with a required `signedIn` and `signedOut`,
  not the name (owner, 8 December 2026).
- One ordered sign-in check for every source (owner, 10 December 2026; revises the two lines above). It takes the first
  clear answer of: a response the page received anyway, the source's one status address, the page's signals, and
  click paths whose missing step ends in 3 s. Signed in counts on any signal; the name is welcome, not required. An
  account signed in without one takes its source's name and is named once a sign-in or a run page shows one.
  WhatsApp's accounts and X's named "compose/articles" are named again that way, once.
- The session state changes only on evidence; the engine never visits a site to check (owner, 24 November 2026).
- Not built: the offer to save a password after a person's own sign-in, which needs automation the page could see
  (coordinator, 25 November 2026).

## Saved logins, devices and tokens

- Saved logins are the host's, kept by the supervisor: the engine machine holds neither them nor a key, and gets one
  field per guided fill a person asked for through the front door (owner, 25 November 2026).
- The host holds the devices: the engine trusts one host key from its start and does not start without it (owner,
  28 and 29 November 2026).
- Only a person's device approves; the host and an engine device never do (coordinator, 29 November 2026).
- An engine device uses only the routes marked for it, reads the catalogue's listing in English, and never adds or
  removes a source (owner, 22 and 26 November 2026).
- Run tokens are issued only by an engine device, scoped to accounts, short-lived, revocable; a token cannot
  approve, and no agent or browser can get one (owner, 21 November 2026).
- A token is bound to the MCP session it is first used with; MCP has no tool that issues or extends one; every
  profile's filter refuses the engine's own addresses (owner, 21 November 2026).

## Operations and the format

- A package is checked against the format's JSON Schema in `@yourcanvas/protocol`; rules a schema cannot express stay
  in the engine, named in the format's document (owner, 21 November 2026).
- No operation code runs in the engine's process: an operation is steps the engine carries out; version 1 has no page
  functions, steps and `extract` only (owner, 21 November 2026).
- `extract` version 1 adds shadow DOM, relative and local dates, rows chosen or skipped by text, text without a child,
  going up then down, an input value in a selector, "1.2k" as 1200; a closed shadow root fails the read (owner,
  21 November 2026).
- A written date is read in the page's declared language, then the profile's, then English (owner, 4 December 2026).
- "More" is a property of a list read (`scroll` or `next`) up to a required `limit`, with `end`; there is no cursor
  (owner, 21 November 2026).
- Every operation has a digest; a test counts only at the read's current digest, and an action is approved for its
  digest each run (owner, 20 and 28 November 2026).
- A setting is declared by the source, filled in per account, fixed once the account is added (owner, 21 November 2026).
- Every page an operation visits must show the account (`account`, `signedOut`, `challenge`); before `fill` and the
  acting click the engine checks again (owner, 21 and 28 November 2026).
- A source keeps `login.url`, `loginOrigins` and `pacing`; `pacing.minIntervalMs` counts from the start of the
  previous run (owner, 21 November 2026).
- The time between reads is one second for every source, the engine's; a gallery source sets none, and a person may
  set an account's own. A read the person starts (a Test, an item they opened, a token with `person`) goes ahead of
  the account's waiting runs and runs at once; Test all, tasks and the assistant wait their turn. After runs that met
  a robot check the wait grows, for every read. Actions are paced as before (owner, 9 December 2026).
- A site's "too many requests" is honoured: a page that answers 429, or 503 with a time to wait, ends the run as
  `rate-limited` and holds that account's reads and actions, the person's too, for the time it gave (a minute when it
  gives none, an hour at most); then the pace is as before. Any other server error ends the run at once as
  `service-error` (owner, 10 December 2026).
- `category` is required, one of a fixed list; the engine knows the id only, its name is the client's (owner, 26 November 2026).
- The engine never visits a package's `site` (owner, 28 November 2026).
- `words.<tag>.json` beside a package holds a language's texts, in no digest; listings take `?language=` with English as
  fallback (owner and coordinator, 26 November 2026).
- `countries` on a source says which countries it is about; absent means everywhere (owner, 26 November 2026).
- The builder (an assistant writing a new read with a builder token, and its proposed reads) is removed: it had no
  product path (owner, 7 December 2026). Revised: an assistant in a conversation may write a whole source; the
  assistant engine checks it as a shared file and proposes it, and the person imports it in the import dialog, marked
  as made by their assistant; this engine never takes one from an engine (owner, 8 December 2026).
- A test read for an assistant that fixes a source: only on an account of a source already added, the source's own read
  or a draft, within its addresses, paced as reads; it gives the shape of what was read and the page's elements without
  their text, never the content; a draft is never kept (owner, 8 December 2026). Revised (owner, 11 December 2026): a
  test read follows the source's own request list (including listed POSTs matched by their JSON body) and the source's
  own WebSockets, as a real read does, and nothing else; unlisted requests and writes stay refused, an action never runs
  in a test read, and on a source with its own WebSockets a draft may not click or type on the page.

## The network

- An allowed address (`origins`, `loginOrigins`) stands for exactly its scheme, host and port, not its site; the
  filter records each address it refuses as off the list, and a read and Test all name the ones the page asked for
  (`unlisted`), so a list is completed, never widened (owner, 8 December 2026; whole sites from 20 November 2026).
  Where an operation may go is an explicit list (`operationOrigins`) (owner, 20 November 2026).
  Revised (owner, 9 December 2026): `origins` and `loginOrigins` may also hold a narrow pattern, `https://*.<suffix>`
  (source format 14), for a site that loads from hosts it numbers by region, as WhatsApp Web's sync from
  `media-<region>.cdn.whatsapp.net`. It stands for exactly one more DNS label under the suffix, https on its default
  port, never an IP address; the suffix lies at least two labels past its public suffix (the Public Suffix List), so
  `*.whatsapp.net`, `*.foo.co.uk` and `*.net` are refused. Never in `operationOrigins`, `requests`, `sockets`,
  `login.url`, `pictureOrigins` or a setting's value; the same for gallery and imported sources, and a person sees
  the pattern as it is written.
- The address filter sits outside the browser and does not open encrypted traffic (20 November 2026).
- A read cannot send a changing request: everything but GET, HEAD and OPTIONS is refused unless the source's request
  list names it, and only a person writes that list (owner, 21 November 2026).
- WebSockets are refused, also when a request list names them; they pass only while an action's acting window is open
  (owner, 21 November 2026). Revised (owner, 8 December 2026): a source may name its own WebSockets (`sockets`, an
  exact origin and path), which a site such as WhatsApp Web needs to show anything. They are open during that source's
  runs and closed when each run ends, on their host and port alone in the address filter, and checked by their whole
  address on every target, where another stops the run. Any source may name them, an imported one too. For such a
  source the gate no longer proves that a read sends nothing: its steps do.
- A read may type into a one-line text or search box, with no key pressed and no entries; the engine checks on the
  page that the field is an `<input>` of type text or search and that the value has no line break (owner,
  8 December 2026).
- A request list may name a site's robot-check addresses and session upkeep; write-named calls and telemetry stay off
  it; Gmail's never names `i/s` (owner, 21 and 22 November 2026).
- The acting window (`src/browser/gate.ts`) stays open as it is: from the acting click until the next page, the
  receipt's `extract` or the end of the run, every request of the page passes. On one condition: an action in a source
  from outside the team lets through only the requests it names; the gallery's check gets that rule once such a source
  is proposed, nothing before (owner, 7 December 2026).
- An action's page is closed before its confirm read or its result, and the writes the gate refused after the acting
  window closed are counted. Revised (coordinator, 11 December 2026; from 10 December 2026): a write to an origin the
  source does not list never counts (cd207b9); when the action has a confirm read or the acting press's post-condition
  (format 23) and that check passes after the click, the action is `done` even if a later own-host write was refused;
  without a passing confirmation, a refused own-host write leaves it `uncertain` (`refused-request`). Gmail's send,
  reply and forward are confirmed in Sent (coordinator, 10 December 2026; Gmail measured that day sends within a second
  of the click, inside the window). An action that removes something confirms by absence (source format 27): its
  confirm read runs before the steps and after, and only a row it showed before counts; a row it did not show leaves
  the action as one without confirm (coordinator, 12 December 2026).
- Reading is allowed; every action needs the person's approval of exactly what will be sent, kept in this engine, never
  in a hook, a skill or a second model (owner, 20 November 2026).
- An action has a switch per account and a Test as a read has, and starts on "Ask first": every run is approved for its
  digest. A person may put any action of an account on "Without asking": an assistant's ask then runs at once, on a
  standing grant the person's device signs, checked again when asked and right before the click, logged as
  `action auto-approved`. A changed action goes back to "Ask first". The Test is the person's own ask, which never runs
  on a grant and works while the action is off; it is not "Test all". This replaces "an action has no switch and no
  test" (owner, 21 November 2026) and the one switch for all of an account's actions (owner, 7 December 2026).
- An assistant may ask an action with `first`: it then waits for approval also on "Without asking". A set-aside of an
  action that sends out is asked with `first`, so it always waits for approval (owner, 8 December 2026).
- Reads run without asking, writes ask first, for every source. Accounts there were keep their switches as they are
  (owner, 9 December 2026).
- An approval is signed over RFC 8785 canonical JSON with Ed25519; the device shows the fields from the bytes it signs
  (owner, 21 November 2026).
- An approval expires; the person may give it longer, within a limit; an expired action is gone (owner,
  21 November 2026).
- One run: a failure before the acting click is `failed`, from the click on `uncertain` until a receipt; nothing is
  repeated blindly (owner, 20 November 2026).
- Before the acting click the action reads back what the page will send, and any difference fails it; a receipt is an
  `extract` after the acting step, optionally confirmed by a list read (owner, 21 November 2026). A receipt without an
  id whose times all lie before the acting click is of something older, such as an older draft with the same subject,
  and the action stays `uncertain` (owner, 7 December 2026).
- An `uncertain` action stays with the person, who marks it done or asks again; the engine never settles it (owner,
  21 November 2026).
- A source's pace for actions is the source's, not the person's; X and Reddit have no limit per day and no wait
  between actions (owner, 6 December 2026). Revised (owner, 8 December 2026): the source's pace is the default, and a
  person may set an account's own actions per day (none to 100) and wait between actions (none to an hour) in the
  source's settings. WhatsApp's default is 30 a day, 20 seconds apart; X and Reddit keep none.

## Reads: switch and test

- A switch per read and per account is the person's; an assistant is refused a read that is off (owner, 28 November 2026).
- The test (`POST /tryouts`) runs once, is kept as that account's last test at that digest, and never moves the switch
  (owner, 28 November 2026).
- Adding an account switches its source's reads on (owner, 28 November 2026).
- Replacing a source keeps each switch as the person left it. A read a gallery source's update brings starts on, one an
  imported source brings starts off; a new action of any source starts on, Ask first (owner, 9 December 2026).
- Test all runs each of a source's own reads on one account, one after another, a person's only, with the package's
  `test` block written by the source's author (owner, 4 December 2026).

## Sources, the catalogue and the gallery

- An engine ships no sources: its catalogue is the gallery's signed bundle, and the sources live in the gallery repo
  (owner, 26 November 2026).
- Sources are added on demand by a person, kept whole in the home, with no restart (owner, 26 November 2026).
- The host fetches the bundle, the engine checks it; the engine machine never talks to the gallery (owner, 26 November 2026).
- A bundle is used only when signed by a trusted gallery key, within a size limit, with a serial never lower than the
  last one taken from the same key, so the reserve key can follow a serial that went too high (owner, 7 December 2026);
  a bundle that fails changes nothing (owner, 26 November 2026).
- Once a bundle of a key is taken, the keys listed before it are refused for good, so the reserve retires a key that
  leaked (owner's go on the shortcut audit, 10 December 2026).
- No bundle yet: an empty catalogue that says why; added sources stay usable (owner, 26 November 2026).
- A test gallery key is for tests only: nothing released passes it (coordinator, 26 November 2026).
- A person may import a source someone shared, from a file or an https address, outside the gallery: added as
  `imported.` and its own id, so a gallery source never replaces it nor it one; marked not reviewed, its actions on Ask
  first, Without asking only on the grant the person's device signs after the app shows the action; updated only by
  importing it again. A shared source holds only its source, operations and words, reaches only https and shares no
  sign-in (owner, 8 December 2026).
- A copy that replaces an imported source says what it widens before it is imported: the addresses it adds, a request
  list that changed, its new or changed actions; never quietly wider (owner, 8 December 2026).

## Open sources

- An open source reads without an account or a browser: exact https origins, a credit, a licence, a contact; one
  `fetch` and one `extract`; feeds through one built-in reader; no general XML language (owner, 23 November 2026).
- A source's credit is shown where the client says where data comes from (owner, 23 November 2026).
- News is one source "Feeds", each feed an address the person approved; a redirect to another origin fails (owner,
  23 November 2026).
- One source, not two, where a site reads with and without an account (owner, 6 December 2026).
- A secret setting is given once and never given back or named (owner, 6 December 2026).
- No general HTML reading and no arithmetic beyond `divide` (coordinator, 6 December 2026).
- Place lookup is Photon by komoot, one lookup per submitted name (owner, 23 November 2026).
- A site's terms are no longer a reason to leave a source out (owner, 6 December 2026).
- Energy prices come from another source than EnergyZero; its choice is the gallery's (owner, 6 December 2026).

## A person's MCP servers

- The engine is the person's one MCP client: tools reach an assistant only through this engine's own tools, never
  directly in a harness (owner, 6 December 2026).
- An engine reads the person's servers, for an assistant to list them: each one's address without its query, user or
  password, never a key or sign-in; it adds none and switches no tool (owner, 8 December 2026).
- The engine never reaches a server itself: the host sends each request on with the key or sign-in it keeps, and the key
  never enters the engine machine (owner and coordinator, 6 December 2026).
- A server's first listing switches every tool on, each on "Ask first"; a tool listed later starts off; a changed tool
  goes off until the person switches it on again (owner, 6 December 2026).
- Proposed on 15 December 2026. A tool without a current read classification runs without asking only on a
  deliberate grant for its current digest. Keep disabled tools off. Recheck saved modes at startup, on catalogue
  changes and on each listing, even offline. The bundled minimum policy keeps older catalogues from restoring
  superseded read classifications. This narrows the owner's 9 December 2026 decision to preserve existing switches.
- The assistant receives account addresses without credentials, queries or fragments. Remove private address
  details from server errors, including errors already saved (owner and coordinator, 15 December 2026).
- To an assistant a tool "Without asking" is a read and one on "Ask first" an action with the normal approval; an
  approved call is uncertain from the moment it is sent (owner, 6 December 2026).
- A server's input schema is not checked by the engine; the server checks its own input (coordinator, 6 December 2026).
- A person's own tool settings always hold: no private-data rule for MCP calls, replacing the coordinator's rule of that
  day (owner, 6 December 2026).
- A server's name is fixed: the person's, else its own at its first listing (its host until then), never changed after;
  its approval signs and shows its host and the tool's raw name (owner, 7 December 2026).
- A tool's name and input schema have a size limit, else it is not taken; its title and description are cut; an answer
  without asking has a size limit; a tool's answer kept as an action's receipt becomes its size and SHA-256 after a
  while (owner, 7 December 2026).
- The gallery may name a service's own MCP server, Zapier first: the catalogue lists it apart from the sources, and the
  person adds it as one of their own servers on the app's Add-a-server screen. The gallery vouches only for its official
  address; its tools stay "Not reviewed" and start on Ask first as any server's. This revises the line of 6 December 2026
  "no aggregators like Zapier or Composio in the list", for Zapier (owner, 9 December 2026).
- An MCP server's address with a user, a password or a query that may carry a key or token (`?token=`) is refused: a
  key goes on the app's own screen, never in an address (owner and coordinator, 9 December 2026).
- A gallery entry whose tools want the account named in every call (Stripe) names a read tool that lists the sign-in's
  accounts: before each typed call the engine asks it, fresh and never kept, and adds the one account's fields. No
  account or several fail the call before anything is sent, so a sign-in that holds live and a sandbox is never used
  by guess (owner, 10 December 2026).
- Turned down: a stream kept open with a server, `outputSchema` (coordinator, 6 December 2026).

## Two versions: Via browser and Via MCP

- A source may offer its site's own MCP server beside the browser (source format 19): the person chooses Via browser or
  Via MCP per account; no hybrid, no fallback between them, no choice per call (owner, 10 December 2026). An account Via
  MCP is the package's, not one of the person's servers: the address is the package's, the home keeps its sign-in under
  the account's id and refuses, unsent, one whose verified email is not the account's name; an unnamed account takes
  that email as its name. Via MCP the browser's session is neither used nor checked.
- An operation the account's version lacks is held: listed with its versions, never in `on` or the assistant's list,
  refused as `only via browser`; its switch is kept. A switch of version is refused while an action runs, cancels the
  actions waiting for approval, clears the account's tests and stops its Test all (owner, 10 December 2026).
- Via MCP follows the gallery's own MCP entries (owner, 10 December 2026, through the package's switches and grants):
  reads run without asking, actions ask first, standing permissions work and stay across a switch.
  An approval Via MCP names and signs the server's host, so a run approved for the other version is refused.
- An MCP server's question (form elicitation) during the call of an action the person approved: a form of no fields or of
  exactly one boolean field is answered from that approval (accepted, the boolean true); any other is shown to the person
  as our approval card with the server's name, message and fields, and their answer, decline or cancel goes back as the
  answer, the action `asking` meanwhile, five minutes at most, then failed with nothing more sent. A read never waits
  for a person: a question there is declined and the read fails (`mcp elicitation`) (owner, 10 December 2026). This
  holds for every MCP call; the action's receipt keeps each question's message and the answer.
- A plain yes-or-no question during a read (a form of no fields and nothing required, or a marked confirmation whose one
  choice allows once) is asked once per account by the person, then remembered (owner, 11 December 2026, revising the
  line above for these questions): without their allow the read fails `mcp asks` and the account keeps the server's
  question for the app to show; with it each such question is answered allow once, never an always choice, and the log
  counts it. The allow is per account, set and removed with PUT /accounts/{id}/read-questions, and holds from the next
  question on. Any other question during a read still fails it (`mcp elicitation`); an action's are answered as above.
- The approval of an action Via MCP shows and signs what its call sends, a lookup's value as found at run time, besides
  the server's host (owner, 10 December 2026: "The approval shows what we send"). Typed calls of gallery entries and
  of packages Via MCP run on one runner: lookups in turn, the call, its pages, one mapper.

## Pictures and drawing

- A field may be a picture: once verified the engine replaces its address with the SHA-256 id of the bytes; the address
  never leaves the engine (owner, 30 November 2026).
- A signed-in source's picture is only what the page itself loaded; no request is made for one (coordinator, 1 December 2026).
- `POST /render` draws widgets so the assistant looks at its widget before it proposes it; the assistant engine's
  alone, it reads nothing of an account (owner, 5 December 2026).

## Profiles

- An idle profile closes; a profile a task holds never closes (owner, 26 November 2026). After a person's read it stays open
  four minutes, not 30 seconds; a profile without room still closes the longest unused first (owner, 8 December 2026).
- Opening a widget warms its accounts: the browser starts and loads the page the read starts from, with the task's
  input; nothing is read. A read nobody waits for any more stops (owner, 8 December 2026).
- A launch restores no tab: session restore stays on for session cookies, the saved tabs go before each launch (owner,
  8 December 2026).
- One browser per profile: a launch is refused while the profile's last browser still runs after the wait, and
  Chromium's lock goes only when its browser is gone or it is from another computer. `Preferences` is written whole; a
  file that cannot be read counts as empty (coordinator, 10 December 2026).

## The engine machine

- For a person the engine runs in the engine machine, a libkrun VM on the host (a Mac, Linux with KVM, or Windows
  through WSL2); the Docker image is the root disk's base and the browser suite's place (owner, 22 November 2026).
- A read-only root disk replaced whole on an upgrade, and a data disk with the home; the engine's code comes with the
  runtime, shared read-only (owner, 30 November 2026).
- The same files make the same root disk (a fixed UUID, hash seed and time), without a journal and without pnpm, so an
  update fetches only the parts of it that changed (owner, 9 December 2026).
- One Linux user per account from a fixed pool, so a browser that breaks its sandbox reaches no other account; the engine
  never runs as root (owner, 22 November 2026; coordinator, 22 November 2026).
- The guest's firewall refuses the host, the home network and every private range (coordinator, 22 November 2026; open
  for the owner).
- No disk encryption: the sites' sessions on disk are not encrypted, as in an ordinary browser; the way to add it later
  stays open (owner, 28 November 2026).
- Accounts share one engine machine; a separate machine per account is not built (owner, 22 November 2026).

## The store and the log

- The store migrates forward only; a shipped step is never edited; a store it cannot read is refused (owner,
  30 November 2026).
- The log keeps who asked, account, operation, digest, outcome and reason, and for an action its input digest,
  approving device and receipt; never read results, input content, passwords or answer text (owner, 21 November 2026).

## Shared code

- `@yourcanvas/protocol` (MIT, pinned to a release archive) holds the shared formats and contracts;
  no copy here (owner, 28 November 2026).

## How we work

- Every piece of work has numbered goals that say when it is done; a review adds no work outside the brief, three rounds
  at most (owner, 20 November 2026).
- Measure what is unknown, then build; do not wait for a measurement the next step does not need (owner, 20 November 2026).
