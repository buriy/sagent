[Русский](export.RU.md)

# Deploy sagent 0.2.0

## ACP v2

Install Node.js and GNU Screen on the execution host. The archive contains only sagent. Check `node -v` and `screen -v` in the service's environment. Use the same Screen version to start and manage a terminal. In tests, Screen 4.09.01 and 5.0.3 timed out when querying each other's sessions.

Run `make package-acp`. The output in `dist/` contains a local manifest (`sagent.json`), a common archive (`sagent-0.2.0.tar.gz`) and its SHA-256 checksum. Set `ARCHIVE_URL` to an HTTPS URL when building a hosted manifest. The same JavaScript runs on x86-64 and ARM64. See [platform requirements](../README.md).

Verify with `sha256sum -c sagent.sha256` on Linux or `shasum -a 256 -c sagent.sha256` on macOS. Import the manifest and archive together, or extract the archive into an empty directory and launch `bin/sagent-acp` by absolute path.

Configure [profiles](README.md) on the execution host. Assign each conversation a unique `SAGENT_SCOPE`. Set `SAGENT_WORKDIR` to restrict the starting directory. Enforce file access with OS permissions. The client sees available profiles in `configOptions` after `session/new`. The first message fixes the selection.

## BB plugin

Add the installed sagent commands to the BB host's `PATH`. Verify the plugin checksum using its companion `.sha256` file. Install on BB 0.50.1 with Plugin SDK 0.6.157.

```sh
tar -xzf sagent-bb-0.1.0.tar.gz
npm ci --prefix provider-screen --ignore-scripts --no-audit --no-fund
bb plugin install "$PWD/provider-screen" --yes
bb plugin list --json
```

Keep the extracted directory in place. Look for sagent with status `running`. The plugin ID `provider-screen` and provider ID `screen` preserve existing chat bindings.
