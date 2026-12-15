[Русский](2026-12-15-harnesses.RU.md)

# ACP package checks

1. Package
   - Run `make package-acp`, verify the checksum and extract into a path containing a space and #. Start the server and check that profiles missing their CLI on PATH are absent.
2. Session isolation
   - Send a prompt and reconnect with the same scope. The session ID and working directory persist. Repeating the message ID returns the saved result.
   - Load the session in a different scope. Expect an unknown session error.
   - [ ] Verify a one-time terminal approval through the ACP client.
