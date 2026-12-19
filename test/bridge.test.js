import test from "node:test"
import assert from "node:assert/strict"
import { createBridge, eventBelongsToLocation } from "../src/bridge.js"

const location = { directory: "/work/a", workspaceID: "ws-a" }
const config = {}
const permission = (sessionID, id, loc = location) => ({
  type: "permission.asked", location: loc,
  data: { sessionID, id, action: "edit", resources: ["/work/a/file"] },
})
const replied = (sessionID, requestID, loc = location) => ({
  type: "permission.replied", location: loc,
  data: { sessionID, requestID, reply: "once" },
})
const outcome = (type, sessionID, loc = location) => ({
  type, location, data: { sessionID, ...(type.endsWith(".failed") ? { error: { message: "private" } } : {}) },
})
const tick = () => new Promise(resolve => setImmediate(resolve))
function make({ sendHeld, sendStatus } = {}) {
  const replies = []
  const statuses = []
  const context = { permission: { reply: async value => replies.push(value) } }
  const bridge = createBridge({
    context, config, location,
    sendHeld: sendHeld ?? (async () => undefined),
    sendStatus: sendStatus ?? (async (_config, payload) => statuses.push(payload)),
  })
  return { ...bridge, replies, statuses }
}

test("location matching distinguishes sibling checkouts and workspaces without canonical collapsing", () => {
  assert.equal(eventBelongsToLocation({ location }, location), true)
  assert.equal(eventBelongsToLocation({ location: { directory: "/work/b", workspaceID: "ws-a" } }, location), false)
  assert.equal(eventBelongsToLocation({ location: { directory: "/work/a" } }, location), false)
  assert.equal(eventBelongsToLocation({ location: undefined }, location), false)
})

test("Maggy allow and deny map only to one-time allow and native reject", async () => {
  for (const [decision, nativeDecision] of [["allow", "once"], ["deny", "reject"]]) {
    const bridge = make({ sendHeld: async () => decision })
    await bridge.onEvent(permission("s1", `r-${decision}`))
    await tick(); await tick()
    assert.deepEqual(bridge.replies, [{ sessionID: "s1", requestID: `r-${decision}`, decision: nativeDecision }])
    bridge.dispose()
  }
})

test("native UI answer cancels only its held request and dismisses by request id", async () => {
  const signals = new Map()
  const pendingResolvers = []
  let index = 0
  const bridge = make({ sendHeld: (_config, _payload, _timeout, signal) => {
    signals.set(String(index++), signal)
    return new Promise(resolve => pendingResolvers.push(resolve))
  } })
  await bridge.onEvent(permission("s1", "r1"))
  await bridge.onEvent(permission("s1", "r2"))
  await bridge.onEvent(permission("s2", "r1"))
  await tick()
  await bridge.onEvent(replied("s1", "r1"))
  await tick()
  assert.equal(bridge.replies.length, 0)
  assert.equal(bridge.pending.has("s1:r1"), false)
  assert.equal(bridge.pending.has("s1:r2"), true)
  assert.equal(bridge.pending.has("s2:r1"), true)
  assert.equal(signals.get("0").aborted, true)
  assert.equal(signals.get("1").aborted, false)
  assert.equal(signals.get("2").aborted, false)
  pendingResolvers[0]("allow") // Late Maggy response cannot override the user's native answer.
  await tick()
  assert.equal(bridge.replies.length, 0)
  assert.deepEqual(bridge.statuses, [{
    hook_event_name: "permission.replied", session_id: "s1", request_id: "r1"
  }])
  bridge.dispose()
})

test("worktree/foreign events never answer or cancel this location's request", async () => {
  const other = { directory: "/work/a-wt", workspaceID: "ws-a" }
  const bridge = make({ sendHeld: async () => "allow" })
  await bridge.onEvent(permission("s1", "r1"))
  await bridge.onEvent(permission("other", "r2", other))
  await bridge.onEvent(replied("other", "r2", other))
  await tick(); await tick()
  assert.deepEqual(bridge.replies, [{ sessionID: "s1", requestID: "r1", decision: "once" }])
  assert.equal(bridge.statuses.length, 0)
  bridge.dispose()
})

test("permission events without Event.location resolve exact Session.Info.location", async () => {
  const replies = []
  const sent = []
  const bridge = createBridge({
    context: {
      session: { get: async ({ sessionID }) => ({ location: { directory: sessionID === "ours" ? location.directory : "/work/other" } }) },
      permission: { reply: async value => replies.push(value) },
    },
    config, location,
    sendHeld: async (_config, payload) => { sent.push(payload); return "allow" },
    sendStatus: async () => {},
  })
  const event = (sessionID, id) => ({
    type: "permission.asked",
    data: { sessionID, id, action: "edit", resources: ["/work/a/file"] },
  })
  await bridge.onEvent(event("ours", "r1"))
  await bridge.onEvent(event("foreign", "r2"))
  await tick()
  assert.equal(sent.length, 1)
  assert.equal(replies[0].requestID, "r1")
  assert.equal(bridge.pending.size, 0)
  bridge.dispose()
})

test("timeouts and network failures leave native permission unanswered", async () => {
  for (const sendHeld of [async () => undefined, async () => { throw Error("offline") }]) {
    const bridge = make({ sendHeld })
    await bridge.onEvent(permission("s1", "r1"))
    await tick(); await tick()
    assert.deepEqual(bridge.replies, [])
    assert.equal(bridge.pending.size, 0)
    bridge.dispose()
  }
})

test("execution outcomes cancel that session and mirror done/error without blocking intake", async () => {
  let release
  const bridge = make({
    sendHeld: () => new Promise(resolve => { release = resolve }),
    sendStatus: async (_config, payload) => bridge.statuses.push(payload),
  })
  await bridge.onEvent(permission("s1", "r1"))
  await bridge.onEvent(permission("s2", "r2"))
  await tick()
  await bridge.onEvent(outcome("session.execution.failed", "s1"))
  await bridge.onEvent(outcome("session.execution.succeeded", "s2"))
  await tick()
  assert.equal(bridge.pending.size, 0)
  assert.deepEqual(bridge.statuses.map(x => x.hook_event_name).sort(), [
    "session.execution.failed", "session.execution.succeeded"
  ])
  release?.("allow")
  await tick()
  assert.deepEqual(bridge.replies, [])
  bridge.dispose()
})

test("plugin unload aborts every outstanding held request", async () => {
  const signals = []
  const bridge = make({ sendHeld: (_config, _payload, _timeout, signal) => {
    signals.push(signal)
    return new Promise(() => {})
  } })
  await bridge.onEvent(permission("s1", "r1"))
  await bridge.onEvent(permission("s2", "r2"))
  await tick()
  bridge.dispose()
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true])
})
