# Maggy for OpenCode

OpenCode asks before an action when its permission rules say `ask`. This server plugin mirrors that native request to Maggy: **Allow** approves that request once, and **Deny** rejects it. OpenCode's own permission prompt stays available; if Maggy is offline, unanswered, dismissed, or returns an invalid response, the plugin does not answer and OpenCode continues with its normal prompt.

The plugin also mirrors successful and failed session executions. Prompts, model replies, tool output, permission metadata, provider error text, and credentials are not sent to Maggy.

## Install

There are two parts to install: Maggy's push-plugin definition from its store, and this OpenCode server plugin.

### 1. Install the Maggy side

Install **OpenCode** from the Maggy app's Plugins store, open its Connect section, and copy the HTTPS setup code. The store entry becomes available after the official Maggy registry listing is published; until then this half of the installation is not available from the store.

### 2. Install the OpenCode side

Requirements: OpenCode server **v2.5.1**, Node.js 20+ for the setup command, and macOS or Linux with `curl` built with TLS support and `--pinnedpubkey` support.

For the simplest credential setup, clone the exact release tag locally and run the setup command there:

```sh
git clone --branch v1.0.0 --depth 1 https://github.com/xavieroyj/maggy-opencode-plugin.git
cd maggy-opencode-plugin
npm install
npm run setup
```

Paste the Maggy setup code at the **hidden prompt**. The setup command validates it and saves it to `~/.config/maggy/opencode-plugin/setup-code` (file mode `0600`, parent directory mode `0700`). It is never placed in OpenCode config, a command argument, an environment variable, or this repository.

Add the plugin to the server's OpenCode config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/maggy-opencode-plugin"]
}
```

This loads the local checkout. OpenCode also supports its pinned Git plugin source form:

```json
"plugins": ["github:xavieroyj/maggy-opencode-plugin#v1.0.0"]
```

If using that Git source form, keep the local tag checkout above for the hidden `npm run setup` credential flow; credentials are shared by the server plugin instance regardless of which supported source form loads it. After changing the config, run `/reload` in the OpenCode TUI. OpenChamber uses the same plugin when connected to that OpenCode server.

To uninstall, remove the plugin entry and delete `~/.config/maggy/opencode-plugin/setup-code`.

## Privacy and transport

Permission requests are sent to `https://<maggy-host>/v1/push/@maggy/opencode-plugin` using `curl -q --noproxy '*'` with redirects disabled, an HTTPS-only protocol restriction, a bounded timeout, and Maggy's pinned public-key hash (`--pinnedpubkey`). Maggy uses a self-signed certificate, so curl's certificate-authority check is bypassed with `-k`; the public-key pin remains enforced. The bearer token and request body are written to owner-readable temporary files, then removed.

The outgoing permission payload includes session and request IDs for correlation. The **card itself displays only the action and all resource strings**. If the request lacks complete details or they exceed the card's 400-byte display limit, the plugin sends no actionable card. A reply is accepted only for HTTP 200 with exactly `{"decision":"allow"}` or `{"decision":"deny"}` and a matching `Maggy-Result` (`answered:allow` or `answered:deny`). Allow is always one-time; the plugin never saves an approval rule.

## Compatibility and verification notes

- OpenCode's location-scoped permission API can fail to resolve a request when a macOS path alias differs between the plugin context and the session event (for example `/var/...` versus `/private/var/...`). In that case the card may appear on Maggy, but OpenCode can reject the plugin's reply as “Permission request not found”; the regular OpenCode prompt remains the fallback. Using the same realpath-normalized project directory in the server and client configuration avoids this mismatch in the isolated smoke test. This is an OpenCode 2.5.1 location-scope limitation, not a Maggy decision.
- `npm run smoke` uses an isolated OpenCode server and a held fake curl transport; it verifies the native event, request correlation, and that a simulated Maggy Allow clears OpenCode's pending permission. `npm test` covers races, cancellation, timeouts, failures, location/worktree isolation, and done/error events.
- Physical Maggy firmware **0.7.2** was verified with an isolated OpenCode **2.5.1** permission prompt over pinned HTTPS. Setup credentials were decoded from USB; real Allow and Deny taps settled the native prompt and cleared the card without leaving held sockets.
- Store-based setup of the OpenCode companion and Done/Error status reporting in OpenChamber have not yet been verified.

## License

MIT. See [LICENSE](LICENSE).
