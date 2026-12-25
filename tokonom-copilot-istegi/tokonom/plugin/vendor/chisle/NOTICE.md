# Vendored Chisle compressor — NOTICE

Files in this directory are copied unmodified from **JayPokale/Chisle** (`hooks/`):

- `chisle-compress-output.js`
- `chisle-config.js`
- `chisle-command-filters.js`
- `LICENSE`

Source: https://github.com/JayPokale/Chisle · commit `904811c85e1a34b466af3daf7dc97e536fbb41b1` · version `chisle` 3.14.2
License: MIT (see `LICENSE` in this directory).

Purpose in Tokonom: deterministic, zero-LLM, zero-network tool-output compression invoked from
`plugins/tokonom/index.ts` through the documented V2 `tool.hook("execute.after")` API.
Read/Edit/Write/Patch outputs are excluded by Chisle's own OpenCode allowlist. Spill/dedup state is
redirected to the project-local directory `.tokonom/state/chisle` (set via `stateDir`), never to
`~/.claude`/`~/.config/opencode`. Tokonom does not modify these files.
