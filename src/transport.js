import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
const NAME = /^[A-Za-z0-9.-]{1,253}$/

export function decodeSetupCode(code) {
  if (typeof code !== "string" || !/^maggy1:[A-Za-z0-9_-]+$/.test(code)) throw Error("Invalid Maggy setup code")
  const json = Buffer.from(code.slice(7), "base64url").toString("utf8")
  const value = JSON.parse(json)
  if (!NAME.test(value.host) || value.host.startsWith(".") || value.host.startsWith("-")) throw Error("Invalid host")
  if (value.plugin !== "@maggy/opencode-plugin" || !/^[0-9a-f]{32}$/.test(value.token)) throw Error("Invalid plugin credentials")
  if (typeof value.pin !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(value.pin)) throw Error("Pinned HTTPS key is required")
  return { host: value.host, token: value.token, pin: value.pin }
}

export function safePayload(event) {
  const p = event?.data ?? {}
  const resources = Array.isArray(p.resources) ? p.resources.filter(x => typeof x === "string") : []
  const action = p.action
  if (resources.length === 0 || resources.length !== p.resources.length ||
      typeof action !== "string" || action.length === 0 || action.length > 100 ||
      typeof p.sessionID !== "string" || !p.sessionID || p.sessionID.length > 200 ||
      typeof p.id !== "string" || !p.id || Buffer.byteLength(p.id, "utf8") > 64) return undefined
  const detail = `${action}\n${resources.join("\n")}`
  if (Buffer.byteLength(detail, "utf8") > 400) return undefined
  const result = {
    hook_event_name: event?.type,
    session_id: p.sessionID,
    request_id: p.id,
    permission: action,
    details: detail,
  }
  if (Buffer.byteLength(JSON.stringify(result), "utf8") >= 8192) return undefined
  return result
}

export async function postHeld(config, payload, timeoutMs = 55000, signal) {
  let dir
  try {
    dir = await mkdtemp(join(tmpdir(), "maggy-opencode-"))
    await chmod(dir, 0o700)
    const cfg = join(dir, "curl.conf"), body = join(dir, "body.json"), response = join(dir, "response")
    const serialized = JSON.stringify(payload)
    if (Buffer.byteLength(serialized, "utf8") >= 8192) return undefined
    await writeFile(cfg, `url = "https://${config.host}/v1/push/@maggy/opencode-plugin"\nheader = "Authorization: Bearer ${config.token}"\nheader = "Content-Type: application/json"\n`, { mode: 0o600 })
    await writeFile(body, serialized, { mode: 0o600 })
    const args = ["-q", "-4", "-sS", "--noproxy", "*", "--max-time", String(Math.ceil(timeoutMs / 1000)), "--connect-timeout", "4", "--max-filesize", "1024",
      "--proto", "=https", "--max-redirs", "0", "--config", cfg, "--data-binary", `@${body}`,
      "--output", response, "--write-out", "%{http_code}\n%header{maggy-result}", "-k", "--pinnedpubkey", `sha256//${config.pin}`]
    const { stdout } = await run("curl", args, { timeout: timeoutMs + 1500, maxBuffer: 4096, signal })
    const [status, maggyResult] = stdout.split("\n")
    if (status !== "200") return undefined
    const text = await readFile(response, "utf8").catch(() => "")
    if (!text || text.length > 1024) return undefined
    const answer = JSON.parse(text)
    if (!answer || typeof answer !== "object" || Array.isArray(answer) ||
        Object.keys(answer).length !== 1 || !["allow", "deny"].includes(answer.decision)) return undefined
    if (maggyResult?.trim() !== `answered:${answer.decision}`) return undefined
    return answer.decision
  } catch {
    return undefined
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function postStatus(config, payload, timeoutMs = 8000) {
  try {
    const dir = await mkdtemp(join(tmpdir(), "maggy-opencode-"))
    try {
      await chmod(dir, 0o700)
      const cfg = join(dir, "curl.conf"), body = join(dir, "body.json")
      const serialized = JSON.stringify(payload)
      if (Buffer.byteLength(serialized, "utf8") >= 8192) return
      await writeFile(cfg, `url = "https://${config.host}/v1/push/@maggy/opencode-plugin"\nheader = "Authorization: Bearer ${config.token}"\nheader = "Content-Type: application/json"\n`, { mode: 0o600 })
      await writeFile(body, serialized, { mode: 0o600 })
      const args = ["-q", "-4", "-sS", "--noproxy", "*", "--max-time", String(Math.ceil(timeoutMs / 1000)), "--connect-timeout", "4",
        "--proto", "=https", "--max-redirs", "0", "--config", cfg, "--data-binary", `@${body}`, "--output", "/dev/null",
        "--write-out", "%{http_code}", "-k", "--pinnedpubkey", `sha256//${config.pin}`]
      const { stdout } = await run("curl", args, { timeout: timeoutMs + 1500, maxBuffer: 4096 })
      return stdout === "200"
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  } catch { return false }
}
