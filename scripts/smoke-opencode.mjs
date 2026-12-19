import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const base = await mkdtemp(join(tmpdir(), "maggy-opencode-smoke-"))
const project = join(base, "project")
const home = join(base, "home")
const xdg = join(base, "config")
const password = `smoke-${crypto.randomUUID()}`
const environment = {
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: base,
  XDG_CONFIG_HOME: xdg,
  XDG_DATA_HOME: join(base, "data"),
  XDG_STATE_HOME: join(base, "state"),
  XDG_CACHE_HOME: join(base, "cache"),
  OPENCODE_CONFIG_DIR: join(xdg, "opencode"),
  OPENCODE_PASSWORD: password,
}
let serverProcess

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(error => error ? reject(error) : resolvePort(port))
    })
  })
}

try {
  for (const dir of [project, home, join(home, ".config/maggy/opencode-plugin"), join(xdg, "opencode")]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  // OpenCode may realpath locations before creating sessions; use the same spelling
  // in the client header so the plugin runtime and permission APIs share that scope.
  const projectDirectory = await realpath(project)
  const bin = join(base, "bin")
  await mkdir(bin, { mode: 0o700 })
  await writeFile(join(bin, "curl"), `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const input = args[args.indexOf("--data-binary") + 1]
const output = args[args.indexOf("--output") + 1]
const payload = JSON.parse(fs.readFileSync(input.slice(1), "utf8"))
if (payload.hook_event_name !== "permission.asked") process.exit(0)
fs.writeFileSync(path.join(process.env.TMPDIR, "permission-post.json"), JSON.stringify(payload))
const gate = path.join(process.env.TMPDIR, "reply-allow")
const poll = setInterval(() => {
  if (!fs.existsSync(gate)) return
  clearInterval(poll)
  fs.writeFileSync(output, JSON.stringify({ decision: "allow" }))
  process.stdout.write("200\\nanswered:allow")
}, 20)
`, { mode: 0o700 })
  environment.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`
  const code = `maggy1:${Buffer.from(JSON.stringify({
    host: "127.0.0.1",
    plugin: "@maggy/opencode-plugin",
    token: "a".repeat(32),
    pin: `${"A".repeat(43)}=`,
  })).toString("base64url")}`
  await writeFile(join(home, ".config/maggy/opencode-plugin/setup-code"), code, { mode: 0o600 })
  await writeFile(join(xdg, "opencode/opencode.json"), JSON.stringify({ plugins: [root] }))

  const port = await freePort()
  const baseURL = `http://127.0.0.1:${port}`
  const headers = {
    authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    "x-opencode-directory": projectDirectory,
    "content-type": "application/json",
  }
  serverProcess = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: projectDirectory,
    env: environment,
    stdio: ["ignore", "ignore", "pipe"],
  })
  let logs = ""
  serverProcess.stderr.on("data", chunk => { logs += chunk.toString() })

  let plugins
  for (let attempt = 0; attempt < 100; attempt++) {
    if (serverProcess.exitCode !== null) throw new Error(`OpenCode exited: ${logs}`)
    try {
      const response = await fetch(`${baseURL}/api/plugin`, { headers })
      if (response.ok) {
        plugins = await response.json()
        if (JSON.stringify(plugins).includes("maggy.opencode")) break
      }
    } catch { /* Wait for server startup. */ }
    await delay(200)
  }
  if (!JSON.stringify(plugins).includes("maggy.opencode")) throw new Error(`plugin did not become active: ${logs}`)

  const createdResponse = await fetch(`${baseURL}/api/session`, {
    method: "POST", headers, body: JSON.stringify({
      title: "Maggy API smoke",
      permissions: [{ action: "edit", resource: "*", effect: "ask" }],
    }),
  })
  if (!createdResponse.ok) throw new Error(`session create failed: ${createdResponse.status}`)
  const session = (await createdResponse.json()).data
  const askedResponse = await fetch(`${baseURL}/api/session/${session.id}/permission`, {
    method: "POST", headers, body: JSON.stringify({ action: "edit", resources: ["/tmp/smoke-file"] }),
  })
  const asked = (await askedResponse.json()).data
  if (!askedResponse.ok || asked.effect !== "ask") throw new Error(`native permission ask failed: ${JSON.stringify(asked)}`)

  let observed
  for (let attempt = 0; attempt < 50 && !observed; attempt++) {
    observed = await readFile(join(base, "permission-post.json"), "utf8").catch(() => undefined)
    if (!observed) await delay(100)
  }
  if (!observed) throw new Error("permission.asked was not forwarded to the simulated Maggy transport")
  const posted = JSON.parse(observed)
  if (posted.hook_event_name !== "permission.asked" || posted.request_id !== asked.id ||
      posted.session_id !== session.id || posted.details !== "edit\n/tmp/smoke-file") {
    throw new Error(`simulated Maggy received a malformed or incorrectly correlated payload: ${observed}`)
  }

  const pendingResponse = await fetch(`${baseURL}/api/session/${session.id}/permission`, { headers })
  const pending = (await pendingResponse.json()).data
  if (!pendingResponse.ok || !pending.some(item => item.id === asked.id)) {
    throw new Error("native permission request was not pending before the simulated Maggy answer")
  }
  await writeFile(join(base, "reply-allow"), "")
  let cleared = false
  for (let attempt = 0; attempt < 50 && !cleared; attempt++) {
    const current = await fetch(`${baseURL}/api/session/${session.id}/permission`, { headers })
    cleared = current.ok && !(await current.json()).data.some(item => item.id === asked.id)
    if (!cleared) await delay(100)
  }
  if (!cleared) throw new Error("native permission remained pending after simulated Maggy returned Allow")
  console.log("PASS: isolated OpenCode server forwarded permission.asked to a held fake Maggy transport and Maggy Allow settled the native request")
} finally {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill("SIGTERM")
    const stopped = await Promise.race([
      new Promise(resolveExit => serverProcess.once("exit", () => resolveExit(true))),
      delay(5000).then(() => false),
    ])
    if (!stopped) {
      serverProcess.kill("SIGKILL")
      await Promise.race([new Promise(resolveExit => serverProcess.once("exit", resolveExit)), delay(1000)])
    }
  }
  await rm(base, { recursive: true, force: true })
}
