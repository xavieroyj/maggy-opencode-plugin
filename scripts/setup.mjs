import { mkdir, writeFile, chmod } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { decodeSetupCode } from "../src/transport.js"

const tty = process.stdin.isTTY
if (!tty) {
  console.error("Run `npm run setup` in an interactive terminal to enter the setup code privately.")
  process.exit(1)
}
process.stdout.write("Maggy setup code (input hidden): ")
process.stdin.setRawMode(true)
process.stdin.resume()
let value = ""
for await (const chunk of process.stdin) {
  for (const c of chunk.toString()) {
    if (c === "\u0003") process.exit(1)
    if (c === "\r" || c === "\n") { process.stdin.setRawMode(false); break }
    if (c === "\u007f" || c === "\b") value = value.slice(0, -1)
    else value += c
  }
  if (!process.stdin.isRaw) break
}
try {
  decodeSetupCode(value)
  const dir = join(homedir(), ".config/maggy/opencode-plugin")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const target = join(dir, "setup-code")
  await writeFile(target, `${value}\n`, { mode: 0o600 })
  await chmod(target, 0o600)
  console.log(`\nSaved credentials in ${target} (mode 600).`)
} catch (error) {
  console.error(`\n${error.message}`)
  process.exitCode = 1
}
