// macOS, Node 24+, both release tags and `npm ci --ignore-scripts` in server/.
// ORCA_BRIDGE_RELEASE_REPO can select a separate trusted checkout. ORCA_BRIDGE_SLOW_TEST=1
// adds two full 152s passive windows with a 240s budget on isolated H=20s relays.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import * as fs from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const repo = resolve(process.env.ORCA_BRIDGE_RELEASE_REPO || join(import.meta.dirname, '../..'))
// Linux CI and generic test discovery must not require a macOS toolchain,
// a full Git checkout with tags, or even the optional server dependency.
const supported = process.platform === 'darwin' && Number(process.versions.node.split('.')[0]) >= 24
const load = path => supported ? import(pathToFileURL(join(repo, path))) : {}
const { createRelayServer } = await load('server/relay-server.mjs')
const { WebSocketServer } = await load('server/node_modules/ws/wrapper.mjs')
const { decodeEnvelope } = await load('src/wire.mjs')
const script = join(import.meta.dirname, 'upgrade-macos-bridge.mjs')
const sentinel = 'SENTINEL_SECRET_TOKEN_DO_NOT_LEAK_98765'
const id = 'upgrade-fixture'
const daemon = 'deploy/bridge/bridge-daemon.mjs'
const runtime = [daemon, 'src/wire.mjs', 'src/wire.d.mts']
const label = 'dev.orca.tunnel-bridge'
const plist = `${label}.plist`, runner = 'run-bridge.sh'
const config = ['.env', 'package.json', runner, plist]
const all = [...runtime, ...config]
const confirm = '--confirm-oob-channel'
const git = ['--git-repo', repo]
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const mode = file => fs.statSync(file).mode & 0o777
const fixtureBytes = supported && Object.fromEntries(['v0.3.0', 'v0.3.1'].map(tag => [tag, Object.fromEntries(runtime.map(key =>
  [key, execFileSync('/usr/bin/git', ['-C', repo, 'cat-file', 'blob', `${tag}:${key}`])]))]))
function write(path, data, permissions = 0o600) {
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path, data, { mode: permissions })
}
function privateOutput(text) {
  assert.ok(!text.includes(sentinel), 'credential leaked')
  assert.ok(!/authorization|bearer |127\.0\.0\.1|upgrade-fixture/i.test(text), 'sensitive metadata leaked')
}
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(key => {
    const file = join(root, key), s = fs.lstatSync(file)
    return [key, s.ino, s.mtimeMs, s.mode, s.isFile() && hash(file)]
  })
}
async function until(fn, max = 5000) {
  const end = performance.now() + max
  while (!fn()) { assert.ok(performance.now() < end, 'fixture deadline'); await sleep(50) }
}
// The isolated controller talks only to the test parent's Unix socket. The
// parent owns/kills ChildProcess objects, never PIDs read from a file.
const mock = `import { connect } from 'node:net'
const s = connect(process.env.HOME + '/ctl', () => s.write(JSON.stringify(process.argv.slice(2)) + '\\n'))
let data = ''
s.on('data', chunk => data += chunk)
s.on('end', () => {
  const reply = JSON.parse(data)
  process.stdout.write(reply.text || '')
  process.exitCode = reply.code || 0
})`

async function fixture(t, options = {}) {
  const home = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'bridge-test-'))
  const target = join(home, 'orca-tunnel-bridge'), source = join(home, 'release')
  const backups = join(home, 'orca-tunnel-bridge-backups'), agents = join(home, 'Library/LaunchAgents')
  const logs = join(home, 'Library/Logs/orca-headless')
  const location = key => join(key === plist ? agents : target, key)
  const backupsList = () => fs.existsSync(backups) ? fs.readdirSync(backups).map(p => join(backups, p)) : []
  let child, cache, mockServer, helloCount = 0, observed = 0, requests = 0, pings, bootDelay = 0
  const actions = [], started = []
  let scheduled, delayedUpgrade
  const out = join(logs, 'bridge.out.log'), err = join(logs, 'bridge.err.log')
  const stop = async () => {
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
    child = null
  }
  const relay = createRelayServer({ port: 0, heartbeatMs: options.realTiming ? 20000 : 1000, token: sentinel, log(message) {
    if (!message.startsWith('bridge authenticated') || actions.length !== 1) return
    const entry = relay._bridges.get(id)
    if (options.stale) Object.defineProperty(entry, 'lastSeenAt', { get: () => entry.connectedAt, set() {} })
    if (options.dropPongs) {
      const send = entry.ws.send.bind(entry.ws)
      entry.ws.send = (data, ...argv) => {
        if (typeof data !== 'string' && decodeEnvelope(data).header.type === 'pong') return
        return send(data, ...argv)
      }
      if (options.accelerate) pings = setInterval(() => { if (entry.ws.readyState === 1) entry.ws.ping() }, 100)
    }
  } })
  const orcad = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/fixture' })
  t.after(async () => {
    clearInterval(pings)
    clearTimeout(scheduled); clearTimeout(delayedUpgrade)
    if (fs.existsSync(agents)) fs.chmodSync(agents, 0o700)
    await stop()
    for (const ws of orcad.clients) ws.terminate()
    orcad.close()
    await relay.close()
    mockServer?.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  if (options.delayed) {
    const [upgrade] = relay.server.listeners('upgrade')
    relay.server.removeListener('upgrade', upgrade)
    relay.server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/_bridge' || delayedUpgrade) return upgrade(req, socket, head)
      delayedUpgrade = setTimeout(() => upgrade(req, socket, head), 13500)
    })
  }
  const [handle] = relay.server.listeners('request')
  relay.server.removeListener('request', handle)
  relay.server.on('request', async (req, res) => {
    const request = ++requests
    if (options.delayed && request <= 3) {
      await sleep(request <= 2 ? 3800 : 3000)
      if (request <= 2) { req.socket.destroy(); return }
    }
    if (request === 1 && options.aclConflict) {
      const key = options.aclConflict
      execFileSync('/bin/chmod', ['+a', key === runner ? 'everyone allow write' : 'everyone allow readattr',
        key === 'parent' ? dirname(location(daemon)) : location(key)])
    }
    if (request === 2 && options.drift === 'daemonMode') fs.chmodSync(location(daemon), 0o644)
    if (request === 2 && options.drift === 'daemon') write(location(daemon), fixtureBytes['v0.3.0'][daemon])
    if (request === 2 && options.drift === 'permissions') fs.chmodSync(location('.env'), 0o644)
    if (request === 2 && options.drift === 'runner') fs.appendFileSync(location(runner), '# changed externally\n')
    if (options.status && requests === 1) { res.writeHead(options.status); res.end(sentinel); return }
    if (options.network && requests === 1) { req.socket.destroy(); return }
    if (options.huge) { res.end('x'.repeat(300000)); return }
    if (options.badJSON) { res.end('{'); return }
    if (options.changeRegistration && requests === 2) relay._bridges.get(id).connectedAt++
    if (options.wrongVersion) relay._bridges.get(id).meta.version = 'bad'
    handle(req, res)
  })
  await once(orcad, 'listening')
  const desktop = randomBytes(32).toString('base64')
  orcad.on('connection', ws => {
    ws.on('error', () => {})
    ws.on('message', data => {
      const msg = JSON.parse(data)
      assert.equal(msg.type, 'e2ee_hello')
      assert.equal(msg.v, 2)
      assert.deepEqual(msg.context, { protocol: 'orca-mobile-e2ee', initiator: 'mobile', responder: 'desktop', transport: 'direct' })
      assert.deepEqual(msg.capabilities, { framing: [2], payloadKinds: ['text', 'binary'] })
      assert.equal(Buffer.from(msg.clientPublicKeyB64, 'base64').length, 32)
      assert.equal(Buffer.from(msg.clientNonceB64, 'base64').length, 32)
      privateOutput(data.toString())
      helloCount++
      ws.send(JSON.stringify({
        type: 'e2ee_ready', v: 2, context: msg.context, clientNonceB64: msg.clientNonceB64,
        desktopNonceB64: randomBytes(32).toString('base64'),
        desktopPublicKeyB64: options.wrongDesktop && helloCount === 2 ? randomBytes(32).toString('base64') : desktop,
        selection: { framing: 2, payloadKinds: ['text', 'binary'] }
      }))
    })
  })
  const { port } = await relay.listen()
  for (const key of runtime) {
    write(location(key), fixtureBytes[options.updated ? 'v0.3.1' : 'v0.3.0'][key])
    write(join(source, key), fixtureBytes['v0.3.1'][key])
  }
  write(location('.env'), [
    `ORCA_TUNNEL_RELAY_HOST=127.0.0.1:${port}`, `ORCA_TUNNEL_SERVER_ID=${id}`,
    `ORCA_TUNNEL_LOCAL_PORT=${orcad.address().port}`, 'ORCA_TUNNEL_LOCAL_PATH=/fixture',
    'ORCA_TUNNEL_HEARTBEAT_MS=60000', `ORCA_TUNNEL_TOKEN='${sentinel}'`,
    'ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK=1', ''
  ].join('\n'))
  write(location('package.json'), options.minimal ? '{"private":true,"type":"module"}\n'
    : '{"name":"orca-tunnel-bridge","private":true,"type":"module"}\n')
  const approvedPath = `${home}/.nvm/versions/node/${process.version}/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
  const definition = (viaBash = false) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${viaBash ? '<string>/bin/bash</string>' : ''}<string>${location(runner)}</string></array>
<key>KeepAlive</key><true/><key>RunAtLoad</key><true/><key>ThrottleInterval</key><integer>5</integer>
<key>WorkingDirectory</key><string>${target}</string>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>${home}</string><key>PATH</key><string>${approvedPath}</string></dict>
<key>StandardOutPath</key><string>${out}</string><key>StandardErrorPath</key><string>${err}</string>
</dict></plist>`
  write(location(plist), definition(options.viaBash))
  write(location(runner), `#!/bin/bash\nset -euo pipefail\nset -a; source "${location('.env')}"; set +a\nexec "${process.execPath}" "${location(daemon)}"\n`, 0o700)
  write(out, `[orca-tunnel-bridge] info: authenticated as ${id}\n`)
  write(err, `[orca-tunnel-bridge] info: authenticated as ${id}\n[orca-tunnel-bridge] warn: heartbeat reply timeout; bridge inactive\n`)
  write(join(home, 'mock-launchctl.mjs'), mock)
  const loadDisk = () => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', location(plist)]))
  const start = () => {
    started.push(hash(location(runner)))
    const o = fs.openSync(cache.StandardOutPath, 'a', 0o600)
    const e = fs.openSync(options.silent && actions.length === 1 ? '/dev/null' : cache.StandardErrorPath, 'a', 0o600)
    const [bin, ...argv] = cache.ProgramArguments
    child = options.wrongProcess ? spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env: {}, stdio: 'ignore' })
      : spawn(bin, argv, { cwd: cache.WorkingDirectory, env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: ['ignore', o, e] })
    fs.closeSync(o); fs.closeSync(e)
  }
  if (options.running) { cache = loadDisk(); start() }
  const domain = `gui/${process.getuid()}`
  mockServer = createServer(socket => {
    socket.on('error', () => {})
    socket.once('data', async raw => {
      const args = JSON.parse(raw), op = args[0]
      const reply = (code = 0, text) => socket.end(JSON.stringify({ code, text }))
      if (op === 'print') {
        assert.deepEqual(args, ['print', `${domain}/${label}`])
        if (options.noDomain) return reply(125)
        if (bootDelay && --bootDelay === 0) {
          if (options.lateBootout) await sleep(1950)
          cache = undefined
        }
        if (!cache) return reply(113)
        const count = ++observed
        if (options.recoveryDrift === actions.length && count === 2) fs.chmodSync(out, 0o644)
        if (options.recoveryMode && actions.length === 1 && count === 2) fs.chmodSync(location(daemon), 0o644)
        const pid = options.unstable && actions.length === 1 && count > 2 ? process.pid
          : options.throttle && count <= 3 ? 0 : child?.exitCode === null ? child.pid : 0
        const argv = cache.ProgramArguments
        const argsBlock = options.hideArguments ? '' : `\targuments = {\n${argv.map(arg => `\t\t${arg}\n`).join('')}\t}\n`
        return reply(0, `\tprogram = ${argv[0]}\n${argsBlock}\tpid = ${pid}\n` +
          `\tworking directory = ${cache.WorkingDirectory}\n\tstdout path = ${cache.StandardOutPath}\n\tstderr path = ${cache.StandardErrorPath}\n`)
      }
      actions.push(op)
      observed = 0
      if (op === 'bootout') {
        assert.deepEqual(args, ['bootout', `${domain}/${label}`])
        if (options.failBootout) return reply(1)
        await stop()
        bootDelay = options.stuckBootout ? 1000 : 3
        return reply()
      }
      if (op === 'bootstrap') {
        assert.deepEqual(args, ['bootstrap', domain, location(plist)])
        if (cache || options.failBootstrap) return reply(5)
        cache = loadDisk()
      } else {
        assert.deepEqual(args, ['kickstart', '-k', `${domain}/${label}`])
        if (options.failKick && actions.length === 1) return reply(1)
        assert.ok(cache) // kickstart retains the previously loaded definition
      }
      await stop()
      if (options.delayed && actions.length === 1) scheduled = setTimeout(start, 4800)
      else start()
      if (actions.length === 1) {
        if (options.readOnlyAgents) fs.chmodSync(agents, 0o500)
        if (options.rotate) for (const file of [out, err]) fs.renameSync(file, file + '.old')
        if (options.truncate) write(err, 'x'.repeat(1000) + '\n')
        if (options.rotateConfig) fs.appendFileSync(location('.env'), '\n# independently rotated\n')
      }
      reply()
    })
  })
  mockServer.listen(join(home, 'ctl'))
  await once(mockServer, 'listening')
  const original = Object.fromEntries(all.map(key => [key, hash(location(key))]))
  const run = async (argv, expected = 0, seconds = 26) => {
    const cli = [script, '--isolated-test', home, ...(options.realTiming ? ['--real-timing'] : ['--health-timeout', String(seconds)]), ...argv]
    const result = await new Promise(done => {
      execFile(process.execPath, cli, {
        cwd: home, timeout: options.realTiming ? 270000 : 45000,
        env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: tmpdir() }
      }, (error, stdout, stderr) => done({ code: error ? error.code : 0, text: stdout + stderr }))
    })
    privateOutput(result.text)
    for (const dir of backupsList()) {
      for (const name of ['upgrade.log', 'manifest.json']) {
        if (!fs.existsSync(join(dir, name))) continue
        assert.equal(mode(join(dir, name)), 0o600)
        privateOutput(fs.readFileSync(join(dir, name), 'utf8'))
      }
    }
    assert.equal(result.code, expected, result.text)
    return result.text
  }
  const verify = (base, updated = false) => {
    for (const key of all) {
      const file = base ? join(base, key) : location(key)
      assert.equal(hash(file), updated && runtime.includes(key) ? hash(join(source, key)) : original[key], key)
      assert.equal(mode(file), key === runner ? 0o700 : 0o600)
    }
    if (base) {
      for (const sub of ['', 'deploy', 'deploy/bridge', 'src']) assert.equal(mode(join(base, sub)), 0o700)
      const data = JSON.parse(fs.readFileSync(join(base, 'manifest.json'), 'utf8'))
      assert.equal(data.version, updated ? '0.3.1' : '0.3.0')
      for (const key of all) assert.equal(data.files[key].sha256, hash(join(base, key)))
    }
  }
  // Build a pinned 0.3.0 backup for fault-injection tests without depending
  // on a previous upgrade. The happy path separately restores a real backup.
  const seed = () => {
    const path = join(backups, 'upgrade-20261201T000000Z-1')
    const manifest = { version: '0.3.0', files: {} }
    for (const key of all) {
      write(join(path, key), fs.readFileSync(location(key)), mode(location(key)))
      manifest.files[key] = { sha256: hash(join(path, key)), mode: mode(location(key)).toString(8) }
    }
    const file = join(path, 'manifest.json')
    write(file, JSON.stringify(manifest))
    write(location(daemon), fixtureBytes['v0.3.1'][daemon])
    const bare = [confirm, '--rollback', path]
    const anchor = ['--manifest-sha256', hash(file)]
    return { path, file, manifest, bare, basic: [...bare, ...anchor], full: [...bare, '--restore-config', ...anchor] }
  }
  return { home, target, source, out, err, backupsList, run, actions, verify, location, seed, definition, started,
    original, approvedPath, cache: () => cache, active: () => relay._bridges.get(id)?.meta?.version,
    requests: () => requests, hellos: () => helloCount, clients: () => orcad.clients.size }
}

if (supported && process.env.ORCA_BRIDGE_SLOW_TEST === '1') describe('production cadence: H=20s, default 240s, passive 152s', { concurrency: 2 }, () => {
  for (const delayed of [false, true]) test(delayed ? '4.8s scheduling + 13.5s WS + two transient API failures' : 'normal start', async t => {
    const f = await fixture(t, { realTiming: true, delayed })
    const start = performance.now()
    await f.run([confirm, ...git])
    const elapsed = performance.now() - start
    assert.ok(elapsed >= (delayed ? 180000 : 152000) && elapsed < 240000)
    assert.equal(f.active(), '0.3.1')
    assert.deepEqual(f.actions, ['bootstrap'])
    assert.equal(f.hellos(), 2)
  })
})

describe('isolated macOS upgrade', { concurrency: 4, skip: supported ? false : 'requires macOS and Node 24+' }, () => {
  test('dry-run source and Git blob are read-only; no confirmation refuses mutation', async t => {
    const f = await fixture(t)
    const before = snapshot(f.home)
    await f.run(['--dry-run', '--source-dir', f.source])
    await f.run(['--dry-run', ...git])
    await f.run(git, 1)
    assert.deepEqual(snapshot(f.home), before)
    assert.deepEqual(f.actions, [])
  })
  test('hash and Git ref rejection before any target or lock mutation', async t => {
    const f = await fixture(t)
    fs.appendFileSync(join(f.source, daemon), '\n// changed')
    const before = snapshot(f.home)
    assert.match(await f.run([confirm, '--source-dir', f.source], 1), /source SHA-256/)
    await f.run([confirm, ...git, '--git-ref', 'v0.3.0'], 1)
    assert.deepEqual(snapshot(f.home), before)
  })
  test('HOME/PATH + minimal package + bash argv: upgrade, 503, no-op rerun and anchored config restore', async t => {
    const f = await fixture(t, { running: true, status: 503, viaBash: true, minimal: true })
    await f.run(['--dry-run', ...git])
    const unchanged = [...runtime.slice(1), ...config].map(k => fs.statSync(f.location(k)).ino)
    const text = await f.run([confirm, '--source-dir', f.source])
    assert.match(text, /Upgrade to v0.3.1 succeeded/)
    const [backup] = f.backupsList()
    f.verify(backup); f.verify(null, true)
    const digest = hash(join(backup, 'manifest.json'))
    assert.ok(text.includes(digest))
    assert.deepEqual([...runtime.slice(1), ...config].map(k => fs.statSync(f.location(k)).ino), unchanged)
    assert.equal(f.active(), '0.3.1')
    const before = snapshot(f.target)
    assert.match(await f.run([confirm, ...git]), /已是 v0.3.1 且健康/)
    assert.equal(f.hellos(), 4)
    assert.equal(f.backupsList().length, 1)
    assert.deepEqual(f.actions, ['kickstart'])
    assert.deepEqual(snapshot(f.target), before)
    await f.run([confirm, '--rollback', backup, '--restore-config', '--manifest-sha256', digest])
    f.verify()
    assert.deepEqual(f.actions, ['kickstart', 'bootout', 'bootstrap'])
    assert.equal(f.active(), '0.3.0')
  })
  test('environment and package allowlists reject extra variables, wrong HOME, unsafe PATH and package behavior', async t => {
    const f = await fixture(t)
    const good = f.definition()
    const homeKey = `<key>HOME</key><string>${f.home}</string>`
    const bad = [
      ...['NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV'].map(key => good.replace(homeKey, `${homeKey}<key>${key}</key><string>unsafe</string>`)),
      good.replace(homeKey, '<key>HOME</key><string>/other</string>'), good.replace(homeKey, ''),
      good.replace(`<string>${f.approvedPath}</string>`, '<integer>1</integer>'),
      ...['', 'bin:/usr/bin', '/usr/bin:', '/bin::/usr/bin', '/bin:.:/usr/bin', '/bin/../bin', '/tmp/bin', `${f.home}/bin`]
        .map(path => good.replace(f.approvedPath, path))
    ]
    for (const definition of bad) {
      write(f.location(plist), definition)
      assert.match(await f.run(['--dry-run', ...git], 1), /plist lint/)
    }
    write(f.location(plist), good)
    for (const key of ['scripts', 'main', 'exports', 'imports', 'dependencies', 'name']) {
      write(f.location('package.json'), JSON.stringify({ private: true, type: 'module', [key]: 'other' }))
      assert.match(await f.run([confirm, ...git], 1), /package baseline/)
    }
    assert.deepEqual(f.actions, [])
    assert.deepEqual(f.backupsList(), [])
  })
  test('old stderr tail without a newline does not consume the new connecting event', async t => {
    const f = await fixture(t)
    fs.appendFileSync(f.err, '[orca-tunnel-bridge] info: authenticated as unfinished')
    const output = await f.run([confirm, ...git])
    assert.match(output, /fresh authentication confirmed/)
    assert.match(output, /Upgrade to v0.3.1 succeeded/)
    assert.equal(f.active(), '0.3.1')
  })
  for (const key of [runner, '.env', daemon, 'parent']) test(`401 plus ${key} ACL conflict: never execute a second start`, async t => {
    const f = await fixture(t, { status: 401, aclConflict: key })
    const text = await f.run([confirm, ...git], 1)
    assert.match(text, /external conflict: ACL.*independent SSH/)
    assert.doesNotMatch(text, /rollback succeeded/i)
    assert.deepEqual(f.actions, ['bootstrap'])
    assert.equal(f.started.length, 1)
    assert.equal(f.requests(), 1)
    const path = key === 'parent' ? dirname(f.location(daemon)) : f.location(key)
    assert.ok(execFileSync('/bin/ls', ['-lde', path]).toString().includes(' allow '), 'external ACL was lost')
    // Safe reversal of our own daemon is separate from authorization to run
    // it. An ACL on the daemon itself or its parent forbids even that rename.
    const expected = key === daemon || key === 'parent' ? hash(join(f.source, daemon)) : f.original[daemon]
    assert.equal(hash(f.location(daemon)), expected)
    assert.equal(f.active(), '0.3.1')
  })
  for (const manual of [false, true]) test(`installed daemon mode 0644 is a conflict on ${manual ? 'manual restore' : 'upgrade'}`, async t => {
    const f = await fixture(t, manual ? { recoveryMode: true } : { drift: 'daemonMode' })
    const text = await f.run(manual ? f.seed().basic : [confirm, ...git], 1)
    assert.match(text, /external conflict: ACL.*independent SSH/)
    assert.doesNotMatch(text, /succeeded/i)
    assert.deepEqual(f.actions, ['bootstrap'])
    assert.equal(mode(f.location(daemon)), 0o644)
    assert.equal(hash(f.location(daemon)), manual ? f.original[daemon] : hash(join(f.source, daemon)))
  })
  test('unchanged read-only sources retain their approved non-private mode', async t => {
    const f = await fixture(t)
    const backup = f.seed()
    for (const key of runtime.slice(1)) fs.chmodSync(f.location(key), 0o444)
    await f.run(backup.basic)
    assert.deepEqual(f.actions, ['bootstrap'])
    for (const key of runtime.slice(1)) assert.equal(mode(f.location(key)), 0o444)
  })
  for (const drift of ['daemon', 'permissions', 'runner']) test(`final gate rejects external ${drift} drift without overwrite or restart`, async t => {
    const existing = drift === 'runner'
    const f = await fixture(t, { drift, updated: existing, running: existing })
    if (existing) { await until(() => f.active() === '0.3.1'); await sleep(100) }
    const text = await f.run([confirm, ...git], 1)
    assert.match(text, /external conflict/)
    assert.doesNotMatch(text, /succeeded|已是 v0.3.1 且健康/)
    assert.deepEqual(f.actions, existing ? [] : ['bootstrap'])
    assert.equal(f.active(), '0.3.1')
    if (drift === 'daemon') assert.equal(hash(f.location(daemon)), f.original[daemon])
    if (drift === 'permissions') assert.equal(mode(f.location('.env')), 0o644)
    if (drift === 'runner') assert.notEqual(hash(f.location(runner)), f.original[runner])
  })
  for (const manual of [true, false]) test(`final gate rejects unsafe log at ${manual ? 'manual' : 'automatic'} recovery exit`, async t => {
    const f = await fixture(t, { status: 401, recoveryDrift: manual ? 1 : 2 })
    const text = await f.run(manual ? f.seed().basic : [confirm, ...git], 1)
    assert.match(text, /external conflict/)
    assert.doesNotMatch(text, /rollback succeeded/i)
    assert.equal(mode(f.out), 0o644)
  })
  for (const mismatch of ['bash argument', 'extra argument', 'missing arguments', 'wrong log', 'wrong cwd']) {
    test(`refuse cached ${mismatch} before replacement or kickstart`, async t => {
      const f = await fixture(t, { running: true, viaBash: mismatch === 'bash argument', hideArguments: mismatch === 'missing arguments' })
      const cache = f.cache()
      if (mismatch === 'bash argument') {
        const other = join(f.target, 'other-runner.sh')
        fs.copyFileSync(f.location(runner), other)
        cache.ProgramArguments[1] = other
      }
      if (mismatch === 'extra argument') cache.ProgramArguments.push('unexpected')
      if (mismatch === 'wrong log') cache.StandardOutPath = f.err
      if (mismatch === 'wrong cwd') cache.WorkingDirectory = f.home
      const before = snapshot(f.target)
      assert.match(await f.run([confirm, ...git], 1), /loaded LaunchAgent arguments or paths unverified/)
      assert.deepEqual(f.actions, [])
      assert.deepEqual(snapshot(f.target), before)
      assert.deepEqual(f.backupsList(), [])
    })
  }
  test('production budget defaults to 240 seconds and rejects less than 180 seconds', async t => {
    const f = await fixture(t, { realTiming: true })
    assert.match(await f.run(['--help']), /Default 240s, minimum 180s/)
    await f.run(['--dry-run', ...git, '--health-timeout', '179'], 1)
    await f.run(['--dry-run', ...git, '--health-timeout', '180'])
    assert.deepEqual(f.actions, [])
  })
  test('first bootstrap without logs safely creates both 0600; transient network failure retries', async t => {
    const f = await fixture(t, { network: true, throttle: true })
    for (const file of [f.err, f.out]) fs.unlinkSync(file)
    await f.run(['--dry-run', ...git])
    assert.ok(!fs.existsSync(f.err) && !fs.existsSync(f.out))
    await f.run([confirm, ...git])
    for (const file of [f.err, f.out]) assert.equal(mode(file), 0o600)
    assert.deepEqual(f.actions, ['bootstrap'])
  })
  test('a single HTTP 429 backs off; --force restarts without replacing unchanged bytes', async t => {
    const f = await fixture(t, { status: 429 })
    write(f.location(daemon), fixtureBytes['v0.3.1'][daemon])
    const before = snapshot(f.target)
    await f.run([confirm, ...git, '--force'])
    assert.deepEqual(f.actions, ['bootstrap'])
    assert.deepEqual(snapshot(f.target), before)
    assert.ok(f.requests() > 2)
  })
  test('unhealthy existing v0.3.1 is not implicitly restarted', async t => {
    const f = await fixture(t)
    write(f.location(daemon), fixtureBytes['v0.3.1'][daemon])
    await f.run([confirm, ...git], 1, 2)
    assert.deepEqual(f.actions, [])
    assert.deepEqual(f.backupsList(), [])
  })
  test('accelerated 100ms WS control ping cannot mask H=1s wire pong blackhole', async t => {
    const f = await fixture(t, { accelerate: true, dropPongs: true })
    assert.match(await f.run([confirm, ...git], 1), /Automatic rollback succeeded/)
    assert.equal(f.hellos(), 0)
    assert.equal(f.active(), '0.3.0')
    f.verify()
  })
  test('L3 mismatch with unwritable LaunchAgents and concurrent config rotation only reverses daemon', async t => {
    const f = await fixture(t, { wrongDesktop: true, readOnlyAgents: true, rotateConfig: true })
    const before = [...runtime.slice(1), ...config].map(k => fs.statSync(f.location(k)).ino)
    assert.match(await f.run([confirm, ...git], 1), /FAILED: health L3[\s\S]+Automatic rollback succeeded/)
    assert.deepEqual([...runtime.slice(1), ...config].map(k => fs.statSync(f.location(k)).ino), before)
    assert.notEqual(hash(f.location('.env')), f.original['.env'])
    assert.equal(hash(f.location(daemon)), f.original[daemon])
    assert.equal(f.active(), '0.3.0')
    assert.equal(f.hellos(), 2)
    await until(() => !f.clients())
  })

  for (const [name, options, layer, timeout = 8] of [
    ['both log files moved after start', { rotate: true }, 'L2'],
    ['same-inode copytruncate beyond old offset', { truncate: true }, 'L2'],
    ['PID changes during stabilization', { unstable: true }, 'L1'],
    ['only historical auth in logs', { silent: true }, 'L2', 3],
    ['authenticated but frozen lastSeenAt', { stale: true }, 'L2', 3],
    ['wire pongs blackholed', { dropPongs: true }, 'L2'],
    ['HTTP 401', { status: 401 }, 'L2'],
    ['HTTP 403', { status: 403 }, 'L2'],
    ['oversized response', { huge: true }, 'L2'],
    ['invalid JSON', { badJSON: true }, 'L2'],
    ['registration generation change', { changeRegistration: true }, 'L2'],
    ['wrong relay version', { wrongVersion: true }, 'L2']
  ]) test(`automatic rollback: ${name}`, async t => {
    const f = await fixture(t, options)
    assert.match(await f.run([confirm, ...git], 1, timeout), /Automatic rollback succeeded/)
    assert.deepEqual(f.actions, ['bootstrap', 'kickstart'])
    const [backup] = f.backupsList()
    f.verify(backup); f.verify()
    await until(() => f.active() === '0.3.0')
    const log = fs.readFileSync(join(backup, 'upgrade.log'), 'utf8')
    assert.match(log, new RegExp(`FAILED: health ${layer}`))
    assert.match(log, /Automatic rollback succeeded/)
    assert.equal(f.hellos(), 0)
    if (options.status || options.huge || options.wrongVersion || options.badJSON) assert.equal(f.requests(), 1)
    if (options.rotate) for (const path of [f.out, f.err]) assert.equal(mode(path), 0o600)
  })

  test('manual payload-only recovery works without logs and preserves later configuration', async t => {
    const f = await fixture(t)
    const { basic } = f.seed()
    fs.unlinkSync(f.out); fs.unlinkSync(f.err); fs.unlinkSync(f.location(daemon))
    fs.appendFileSync(f.location('.env'), '# independent update\n')
    const before = config.map(k => [fs.statSync(f.location(k)).ino, hash(f.location(k))])
    await f.run(basic)
    assert.deepEqual(config.map(k => [fs.statSync(f.location(k)).ino, hash(f.location(k))]), before)
    assert.equal(mode(f.out), 0o600); assert.equal(mode(f.err), 0o600)
    assert.equal(f.active(), '0.3.0')
  })
  test('full rollback requires external digest, handles missing pieces and reloads cached plist', async t => {
    const f = await fixture(t, { running: true, throttle: true })
    // The saved definition invokes bash. The already loaded definition invokes the runner directly.
    write(f.location(plist), f.definition(true))
    const b = f.seed()
    assert.equal(f.cache().ProgramArguments[0], f.location(runner))
    fs.unlinkSync(f.location('.env')); fs.unlinkSync(f.location(runner))
    write(f.location(plist), 'damaged')
    await f.run([...b.bare, '--restore-config'], 1)
    await f.run([...b.full.slice(0, -1), 'a'.repeat(64)], 1)
    assert.deepEqual(f.actions, [])
    await f.run(b.full)
    assert.deepEqual(f.actions, ['bootout', 'bootstrap'])
    assert.equal(f.cache().ProgramArguments[0], '/bin/bash')
    assert.equal(f.active(), '0.3.0')
    for (const key of all) assert.equal(hash(f.location(key)), hash(join(b.path, key)))
  })
  test('all rollbacks require an OOB digest; pinned old/new substitution and wrong expected version fail', async t => {
    const f = await fixture(t), b = f.seed()
    await f.run([...b.bare, '--dry-run'], 1)
    await f.run(b.bare, 1)
    await f.run([...b.basic, '--expected-version', 'v0.3.1'], 1)
    await f.run([...b.basic, '--expected-version', 'v0.3.0', '--dry-run'])
    const file = join(b.path, daemon)
    write(file, fixtureBytes['v0.3.1'][daemon])
    b.manifest.version = '0.3.1'
    b.manifest.files[daemon].sha256 = hash(file)
    write(b.file, JSON.stringify(b.manifest))
    await f.run(b.bare, 1)
    assert.match(await f.run([...b.basic, '--force'], 1), /manifest SHA-256/)
    await f.run([...b.full, '--force'], 1)
    assert.match(await f.run([...b.bare, '--manifest-sha256', hash(b.file), '--expected-version', 'v0.3.0', '--force'], 1), /expected-version/)
    assert.deepEqual(f.actions, [])
    f.verify(null, true)
  })
  test('same-version manual recovery requires --force and is not called a downgrade', async t => {
    const f = await fixture(t), b = f.seed()
    write(f.location(daemon), fixtureBytes['v0.3.0'][daemon])
    for (const cli of [b.basic, b.full]) assert.match(await f.run(cli, 1), /already at target/)
    assert.deepEqual(f.actions, [])
    const output = await f.run([...b.basic, '--expected-version', 'v0.3.0', '--force'])
    assert.match(output, /Same-version recovery/)
    assert.doesNotMatch(output, /Manual rollback/)
  })
  test('same-directory runner + manifest edit rejected even after recomputing local hashes', async t => {
    const f = await fixture(t)
    const b = f.seed()
    const path = join(b.path, runner)
    fs.appendFileSync(path, '# tampered\n')
    b.manifest.files[runner].sha256 = hash(path)
    write(b.file, JSON.stringify(b.manifest))
    await f.run(b.full, 1)
    await f.run(b.basic, 1)
    await f.run([...b.full.slice(0, -1), hash(b.file)], 1)
    assert.deepEqual(f.actions, [])
    f.verify(null, true)
  })
  test('strict backup rejects missing files, unsafe modes, symlinks and non-pinned release bytes', async t => {
    const f = await fixture(t)
    const b = f.seed(), path = join(b.path, daemon)
    fs.chmodSync(path, 0o644)
    await f.run(b.full, 1)
    fs.unlinkSync(path)
    await f.run(b.full, 1)
    fs.symlinkSync(f.location(daemon), path)
    await f.run(b.full, 1)
    fs.unlinkSync(path)
    write(path, '// unknown release')
    b.manifest.files[daemon].sha256 = hash(path)
    write(b.file, JSON.stringify(b.manifest))
    await f.run([...b.full.slice(0, -1), hash(b.file)], 1)
    assert.deepEqual(f.actions, [])
  })
  test('even matching digest cannot authorize unsafe plist or dynamic .env', async t => {
    const f = await fixture(t)
    const b = f.seed()
    for (const [key, text] of [[plist, 'bad XML'], [plist, f.definition().replace(label, 'wrong')],
      [plist, f.definition().replace(f.out, f.err)], [plist, f.definition().replace(f.location(runner), '/bin/false')],
      ['.env', 'ORCA_TUNNEL_TOKEN=$(exit 1)\n']]) {
      const path = join(b.path, key), original = fs.readFileSync(path)
      write(path, text)
      b.manifest.files[key].sha256 = hash(path)
      write(b.file, JSON.stringify(b.manifest))
      await f.run([...b.full.slice(0, -1), hash(b.file)], 1)
      write(path, original)
      b.manifest.files[key].sha256 = hash(path)
    }
    assert.deepEqual(f.actions, [])
  })
  test('damaged live runner is not started on payload rollback; full recovery never executes damaged fallback', async t => {
    const f = await fixture(t, { running: true, failKick: true, failBootstrap: true })
    const b = f.seed()
    write(f.location(runner), '#!/bin/bash\nexec /bin/sleep 90\n')
    const damaged = hash(f.location(runner))
    await f.run(b.basic, 1)
    assert.deepEqual(f.actions, [])
    const output = await f.run(b.full, 1)
    assert.match(output, /manual restoration failed/)
    assert.doesNotMatch(output, /rollback succeeded/i)
    assert.deepEqual(f.actions, ['bootout', 'bootstrap'])
    assert.ok(!f.started.includes(damaged))
    assert.equal(hash(f.location(runner)), f.original[runner])
    const forensic = f.backupsList().find(p => p !== b.path)
    await f.run([confirm, '--rollback', forensic, '--manifest-sha256', hash(join(forensic, 'manifest.json'))], 1)
    assert.deepEqual(f.actions, ['bootout', 'bootstrap'])
  })
  test('failed manual kickstart never retries the old snapshot', async t => {
    const f = await fixture(t, { running: true, failKick: true })
    const b = f.seed()
    const text = await f.run(b.basic, 1)
    assert.match(text, /manual restoration failed/)
    assert.doesNotMatch(text, /rollback succeeded/i)
    assert.deepEqual(f.actions, ['kickstart'])
    assert.equal(hash(f.location(daemon)), f.original[daemon])
  })
  test('a stable arbitrary Node PID is not a recovered bridge', async t => {
    const f = await fixture(t, { wrongProcess: true })
    const b = f.seed()
    const text = await f.run(b.basic, 1, 2)
    assert.match(text, /manual restoration failed \(health L1/)
    assert.doesNotMatch(text, /rollback succeeded/i)
    assert.equal(f.active(), undefined)
  })
  for (const option of ['failBootout', 'stuckBootout', 'lateBootout', 'noDomain']) test(`full rollback fails closed on ${option}`, async t => {
    const f = await fixture(t, { running: true, [option]: true })
    const b = f.seed()
    const before = snapshot(f.target)
    await f.run(b.full, 1)
    assert.deepEqual(f.actions, option === 'noDomain' ? [] : ['bootout'])
    assert.deepEqual(snapshot(f.target).map(([k, ino, , m, h]) => [k, ino, m, h]), before.map(([k, ino, , m, h]) => [k, ino, m, h]))
  })
  test('dry-run and mutation reject exposed credentials, links, unsafe log parents and shell assignments identically', async t => {
    const f = await fixture(t)
    const both = async () => {
      const before = snapshot(f.home)
      await f.run(['--dry-run', ...git], 1)
      await f.run([confirm, ...git], 1)
      assert.deepEqual(snapshot(f.home), before)
    }
    for (const file of [f.location('.env'), f.location(plist), f.location(runner), f.err]) {
      const old = mode(file)
      fs.chmodSync(file, old | 0o044); await both(); fs.chmodSync(file, old)
      fs.renameSync(file, file + '.copy'); fs.symlinkSync(file + '.copy', file)
      await both(); fs.unlinkSync(file); fs.renameSync(file + '.copy', file)
    }
    const parent = dirname(f.err)
    fs.chmodSync(parent, 0o777); await both(); fs.chmodSync(parent, 0o700)
    fs.renameSync(parent, parent + '.copy'); fs.symlinkSync(parent + '.copy', parent)
    await both(); fs.unlinkSync(parent); fs.renameSync(parent + '.copy', parent)
    const env = f.location('.env'), original = fs.readFileSync(env, 'utf8')
    for (const bad of ['0x1234', '123a', '$(exit 1)', '$PORT', '123\nORCA_TUNNEL_LOCAL_PORT=6768']) {
      write(env, original.replace(/LOCAL_PORT=\d+/, () => `LOCAL_PORT=${bad}`))
      await both()
    }
    assert.deepEqual(f.actions, [])
  })
  test('unsafe lock mode, symlink, extra hard link, directory and allow ACL cannot acquire or mutate', async t => {
    const f = await fixture(t)
    const path = join(f.home, '.orca-tunnel-bridge-upgrade.flock')
    const checkBusy = async () => assert.match(await f.run([confirm, ...git], 1), /lock busy or unsafe/)
    fs.symlinkSync(f.location(daemon), path); await checkBusy(); fs.unlinkSync(path)
    write(path + '.other', 'unrelated')
    fs.linkSync(path + '.other', path); await checkBusy(); fs.unlinkSync(path)
    fs.mkdirSync(path); await checkBusy(); fs.rmdirSync(path)
    write(path, '', 0o644); fs.chmodSync(path, 0o644); await checkBusy()
    fs.chmodSync(path, 0o600)
    execFileSync('/bin/chmod', ['+a', 'everyone allow readattr', path])
    await checkBusy()
    assert.deepEqual(f.actions, [])
    f.verify()
  })
  test('legacy dead PID with reaping/ and empty PID are migrated; live legacy PID blocks', async t => {
    const f = await fixture(t)
    const b = f.seed(), lock = join(f.home, '.orca-tunnel-bridge-upgrade.lock')
    write(join(lock, 'pid'), String(process.pid))
    await f.run(b.basic, 1)
    assert.deepEqual(f.actions, [])
    for (const pid of ['999999', '']) {
      write(join(lock, 'pid'), pid)
      fs.mkdirSync(join(lock, 'reaping'))
      await f.run([...b.basic, '--force'])
      assert.ok(!fs.existsSync(lock))
    }
  })
  test('concurrent operation cannot enter or delete the active kernel lock; lock releases on exit', async t => {
    const f = await fixture(t, { silent: true })
    const first = f.run([confirm, ...git], 1, 4)
    await until(() => f.actions.length === 1)
    const lock = join(f.home, '.orca-tunnel-bridge-upgrade.flock')
    const inode = fs.statSync(lock).ino
    for (let n = 0; n < 2; n++) assert.match(await f.run([confirm, ...git], 1), /upgrade lock busy/)
    assert.equal(fs.statSync(lock).ino, inode)
    assert.deepEqual(f.actions, ['bootstrap'])
    await first
    const backup = f.backupsList()[0]
    await f.run([confirm, '--rollback', backup, '--manifest-sha256', hash(join(backup, 'manifest.json')), '--force'])
    assert.equal(fs.statSync(lock).ino, inode)
  })
  test('production entry rejects inherited test hook even with manipulated CDPATH', async t => {
    const f = await fixture(t)
    const before = snapshot(f.home)
    const msg = await new Promise(done => execFile('/bin/bash', [script.replace('.mjs', '.sh'), '--help'], {
      env: { HOME: f.home, CDPATH: f.home, ORCA_UPGRADE_TEST_HOME: f.home }
    }, (error, stdout, stderr) => done({ code: error?.code, text: stdout + stderr })))
    assert.equal(msg.code, 1)
    assert.match(msg.text, /does not accept test/)
    assert.deepEqual(snapshot(f.home), before)
  })
})
