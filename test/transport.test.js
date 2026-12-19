import test from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { decodeSetupCode, postHeld, safePayload } from "../src/transport.js"

const encode = (value) => `maggy1:${Buffer.from(JSON.stringify(value)).toString("base64url")}`
const config = { host: "maggy-abcd.local", plugin: "@maggy/opencode-plugin", token: "a".repeat(32), pin: "A".repeat(43) + "=" }

test("decodes only valid setup codes with pinned HTTPS credentials", () => {
  assert.deepEqual(decodeSetupCode(encode(config)), { host: config.host, token: config.token, pin: config.pin })
  for (const value of [
    "maggy2:bad",
    encode({ ...config, host: "evil.example/path" }),
    encode({ ...config, plugin: "@maggy/other" }),
    encode({ ...config, token: "x" }),
    encode({ ...config, pin: undefined }),
  ]) assert.throws(() => decodeSetupCode(value))
})

test("outgoing permission payload is an allowlisted projection, not original event", () => {
  const projected = safePayload({ type: "permission.asked", data: {
    sessionID: "s1", id: "r1",
    action: "bash", resources: ["git status"], source: { type: "tool", id: "bash", messageID: "m1" },
    message: "private prompt", output: "private output", credentials: "secret"
  } })
  assert.deepEqual(projected, {
    hook_event_name: "permission.asked", session_id: "s1", request_id: "r1",
    permission: "bash", details: "bash\ngit status"
  })
  assert.equal(JSON.stringify(projected).includes("secret"), false)
})

test("missing or oversized permission context cannot create an actionable payload", () => {
  assert.equal(safePayload({ type: "permission.asked", data: { prompt: "private" } }), undefined)
  assert.equal(safePayload({ type: "permission.asked", data: { action: "edit", resources: [] } }), undefined)
  assert.equal(safePayload({ type: "permission.asked", data: { action: "edit", resources: ["x".repeat(401)] } }), undefined)
  assert.equal(safePayload({ type: "permission.asked", data: { action: "edit", resources: ["ok", 2] } }), undefined)
  assert.equal(safePayload({ type: "permission.asked", data: { action: "edit", resources: ["😀".repeat(101)] } }), undefined)
  assert.equal(safePayload({ type: "permission.asked", data: { action: "edit", resources: ["x"], sessionID: "s".repeat(201), id: "r1" } }), undefined)
  assert.equal(safePayload({ type: "permission.asked", data: { action: "edit", resources: ["x"], sessionID: "s1", id: "r".repeat(65) } }), undefined)
})

test("held transport accepts only a decision whose authenticated Maggy result agrees", async () => {
  const dir = await mkdtemp(join(tmpdir(), "maggy-curl-test-"))
  const oldPath = process.env.PATH
  const oldBody = process.env.MAGGY_TEST_BODY
  const oldResult = process.env.MAGGY_TEST_RESULT
  const oldArgs = process.env.MAGGY_TEST_ARGS
  try {
    const curl = join(dir, "curl")
    await writeFile(curl, `#!/bin/sh
out=
for arg in "$@"; do
  if [ "$prev" = output ]; then out="$arg"; fi
  if [ "$prev" = write-out ]; then :; fi
  case "$arg" in
    --output) prev=output ;;
    --write-out) prev=write-out ;;
    *) prev= ;;
  esac
done
printf '%s' "$MAGGY_TEST_BODY" >"$out"
printf '200\\n%s' "$MAGGY_TEST_RESULT"
printf '%s\\n' "$@" >"$MAGGY_TEST_ARGS"
`, { mode: 0o700 })
    await chmod(curl, 0o700)
    process.env.PATH = `${dir}${delimiter}${oldPath ?? ""}`
    const config = { host: "maggy-abcd.local", token: "a".repeat(32), pin: "A".repeat(43) + "=" }
    const payload = { hook_event_name: "permission.asked" }
    process.env.MAGGY_TEST_BODY = '{"decision":"allow"}'
    process.env.MAGGY_TEST_RESULT = "answered:allow"
    process.env.MAGGY_TEST_ARGS = join(dir, "args")
    assert.equal(await postHeld(config, payload, 1000), "allow")
    const args = await readFile(process.env.MAGGY_TEST_ARGS, "utf8")
    assert.match(args, /--noproxy\n\*\n/)
    assert.match(args, /--pinnedpubkey\nsha256\/\//)
    assert.equal(args.includes(config.token), false)

    process.env.MAGGY_TEST_RESULT = "answered:deny"
    assert.equal(await postHeld(config, payload, 1000), undefined)
    process.env.MAGGY_TEST_BODY = ""
    process.env.MAGGY_TEST_RESULT = "answered:allow"
    assert.equal(await postHeld(config, payload, 1000), undefined)
  } finally {
    process.env.PATH = oldPath
    if (oldBody === undefined) delete process.env.MAGGY_TEST_BODY
    else process.env.MAGGY_TEST_BODY = oldBody
    if (oldResult === undefined) delete process.env.MAGGY_TEST_RESULT
    else process.env.MAGGY_TEST_RESULT = oldResult
    if (oldArgs === undefined) delete process.env.MAGGY_TEST_ARGS
    else process.env.MAGGY_TEST_ARGS = oldArgs
    await rm(dir, { recursive: true, force: true })
  }
})
