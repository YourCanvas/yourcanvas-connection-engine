<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/your-canvas-dark.png">
    <img src="docs/images/your-canvas-light.png" alt="Your Canvas" width="230">
  </picture><br>
  Connection engine
</h1>

<p align="center">
  <a href="https://yourcanvas.ai/download/"><img src="https://img.shields.io/badge/beta-FFD84A" alt="Download the beta"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-AGPL--3.0--or--later-5E5A52" alt="AGPL-3.0-or-later"></a>
  <img src="https://img.shields.io/badge/Node-26%2B-2A7146" alt="Node 26 or later">
</p>

<p align="center"><b>Read from the sites you use and decide what your assistant can change.</b></p>

<p align="center">
  <a href="https://yourcanvas.ai/download/">Get the app</a> · <a href="#develop">Develop</a> · <a href="https://github.com/YourCanvas/yourcanvas#source-code">All repositories</a>
</p>

A widget can read your inbox. Sending a reply asks you to approve the exact recipient and message unless you’ve explicitly allowed that action to run without asking.

The [supervisor](https://github.com/YourCanvas/yourcanvas-supervisor) starts the engine in an isolated virtual machine. Each signed-in account has its own browser and rules for which addresses it can reach.

## Develop

Use Node 26 or later and pnpm 12. From this checkout, clone the gallery next to it. If you already have the gallery elsewhere, set `YC_GALLERY` to its folder and skip the clone.

```sh
git clone https://github.com/YourCanvas/yourcanvas-gallery ../yourcanvas-gallery
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
```

Tests use [local fixtures](fixtures/) and [test webmail](fixtures/webmail/). No real accounts are needed.

<details>
<summary>Run browser tests or build the virtual machine</summary>

Both commands need Docker. Run them one at a time.

- `pnpm test:browser` runs the browser suite against the local test sites.
- `sh vm/build.sh` builds the engine machine’s root disk in `~/.cache/yce-machine`.

Run `pnpm test:krun:heavy` in the supervisor checkout to test inside the machine.

</details>

## Explore a source

The engine loads sources from the gallery’s signed bundle. Compare [Weather](https://github.com/YourCanvas/yourcanvas-gallery/tree/main/sources/weather), which needs no account, with [Gmail](https://github.com/YourCanvas/yourcanvas-gallery/tree/main/sources/gmail). Each describes the site in `source.json` and keeps each operation in a separate JSON file.

[Source format](https://github.com/YourCanvas/yourcanvas-protocol/blob/main/format/README.md) · [API contract](https://github.com/YourCanvas/yourcanvas-protocol/blob/main/contracts/openapi.json) · [Design decisions](docs/decisions.md)

---

[Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md) · [AGPL-3.0-or-later](LICENSE)

[App store permission](LICENSE-APP-STORE) · [Extension permission](LICENSE-EXTENSIONS) · [Third-party notices](NOTICE)
