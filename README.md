# malabar-family

Family plugin suite for [`malabar-core`](https://github.com/snailsquid/malabar-core), packaged for [`malabar-registry`](https://github.com/snailsquid/malabar-registry).

## Structure

Each plugin lives in its own top-level directory as a self-contained ES module (`plugin.json` + `index.js`, zero build step), matching `LocalFolderRegistry` and `malabar-registry` `subdir` discovery:

- `chores/` — Family chore tracking (`id: "chores"`)
- `to-buy/` — Shared grocery / shopping list (`id: "to-buy"`)
- `remind-me/` — One-shot & recurring reminders (`id: "remind-me"`)

## Local Testing

Run with `malabar-cli` from `malabar-core`:

```sh
cargo run --manifest-path ../malabar/Cargo.toml --bin malabar-cli -- --plugins .
```

Then in the simulator:

```text
!market
!enable chores
!enable to-buy
!enable remind-me
```
