[Русский](README.RU.md)

# Profiles and sessions

The command name selects the profile. Create `~/.scodex.key`, `~/.sclaude.key` or `~/.sgrok.key` with mode 600. Replace the sample values with your endpoint, key and existing directory.

```ini
BASE_URL=https://api.example.org/v1
KEY=<API_KEY>
ROOT=/path/to/project
```

Grok also requires `MODEL`. The client can set `AIMOS_WORKDIR` instead of `ROOT`. For another account, link `scodex2` to `scodex` and create `~/.scodex2.key`. Use `scodex-cli --check scodex2` to check the configuration without starting a model.

For interactive Codex on Linux, install the executable at `~/bin/codex`. On macOS, put it on `PATH`. Claude and Grok use `PATH`. ACP requires all selected CLIs on its own `PATH`.

## Commands

The examples use the `scodex` profile command. For Claude or Grok use `sclaude` or `sgrok`. In `scodex stop DEMO`, `stop` is the subcommand and `DEMO` is the terminal name you chose.

Replace `<NAME>` with a terminal name, `<UUID>` with a conversation ID and `<PROMPT>` with your prompt. Square brackets mark optional arguments. Omit both kinds of brackets when typing the command.

- `scodex <NAME> [<PROMPT>]` starts a terminal or attaches to an existing one. `scodex new` picks the first available C number.
- `scodex list` shows registered terminals for this profile. `scodex history` shows the ten latest conversations in the agent history.
- `scodex session <NAME> [<UUID>]` prints the conversation ID and checks it against the optional UUID.
- `scodex rename <OLD_NAME> <NEW_NAME>` renames a terminal. `srename <OLD_NAME> <NEW_NAME>` also works for ordinary Screen terminals.
- `scodex stop <NAME>` saves the conversation and stops its process. `scodex restart <NAME>` opens it again.
- `scodex resume <NAME>` opens a saved terminal. Use `scodex resume <UUID>` to select a conversation or `scodex resume <NEW_NAME> <UUID>` to give it another name. `scodex resume <NEW_NAME> <SAVED_NAME>` selects a saved terminal by name. Other queries go to the agent's session picker.
- `scodex --network <NAME>` allows networking in the workspace-write sandbox. Use `scodex --network restart <NAME>` or `scodex --network resume <NAME>` for existing sessions outside BB.

## Access and files

Use trusted accounts only. BB Codex sessions bypass approvals and sandboxing. BB Grok sessions approve actions automatically. Claude skips permission checks outside ACP. The default interactive scodex profile sets approval requests to never. Resume preserves the saved access mode.

Terminal registrations live in `~/.sagent/screens`, snapshots in `~/.sagent/resume` and ACP state in `~/.sagent/acp`. Each ACP scope has a private Screen socket directory under `~/.sagent/pty`. The agents keep their own logs under `~/.codex/sessions`, `~/.claude/projects` and `~/.grok/sessions`. Keep these directories and profile keys private.
