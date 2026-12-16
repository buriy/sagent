[Русский](README.RU.md)

# sagent

Run Codex, Claude Code or Grok in named GNU Screen sessions. Detach with `Ctrl-a d`, then reconnect from a terminal or use the [BB plugin or ACP server](docs/export.md).

## Install

Use Node.js 20 or later, GNU Screen 4.6 or later and the CLI of each agent you plan to run. The core has no npm dependencies.

- Linux requires access to the agent's processes in `/proc`, plus `flock` and `prlimit` from util-linux.
- On macOS, run `brew install screen` and put Homebrew first in `PATH`. Check `screen -v`. The built-in Screen lacks the required query support. Process discovery uses the system `ps`, `lsof` and `stty`. Live verification on macOS is pending.

```sh
make install
export PATH="$HOME/bin:$PATH"
scodex --help
```

Installation writes to `$HOME/bin/.sagent` and links the commands into `$HOME/bin`. Set `PREFIX` to change the destination. Configure a [profile](docs/README.md) before starting a session.

Here `DEMO` is a terminal name you choose. Run the first command and detach with `Ctrl-a d` before running the rest. The words `list`, `stop` and `resume` are subcommands.

```sh
scodex DEMO
scodex list
scodex stop DEMO
scodex resume DEMO
```

## Verify

`make diff` compares the installed files with the source. `make test` runs offline with temporary profiles and real Screen sessions. `make package-acp` runs these tests and builds the archive.

`make test-resume` starts all three installed agents and can incur charges. Use an already trusted working directory. To check just Codex, run `node tests/resume.mjs scodex`. The test leaves a blocked session available for inspection and never accepts trust prompts.
