// macOS user LaunchAgent upgrade. Production callers use the .sh entry point.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { bridgeProbe } from './upgrade-bridge-probe.mjs'

process.umask(0o077)
const commit = '2f3942b018982bf98aab3c3319eb846bdc83000d'
const daemon = 'deploy/bridge/bridge-daemon.mjs'
const hashes = {
  [daemon]: '252e64b2c6aabe4cf858cfbed43996f071b4303bd13ce13d7df2c49564dc34b6',
  'src/wire.mjs': '15b2707de6d24888f256e79315cdcf2a66fe718025e787fe32942f4b9460ef52',
  'src/wire.d.mts': 'f5a0a5775ee92717c02d509325a1e306c18a61057cd14eb90a9f6d2b3d3509e2'
}
const previousHash = '875ea00029a271e98201601ba780c63a9750534c6384873506cdd9fc40197867'
const runtime = Object.keys(hashes)
const label = 'dev.orca.tunnel-bridge'
const plist = `${label}.plist`
const runner = 'run-bridge.sh'
const config = ['package.json', runner, '.env', plist]
const files = [...runtime, ...config]
const uid = process.getuid()
const domain = `gui/${uid}`
const service = `${domain}/${label}`
// Only the test suite invokes this module directly with a separate entry prefix.
// Once selected, the mock controller cannot fall back to real launchctl.
const args = process.argv.slice(2)
const testing = args[0] === '--isolated-test'
const home = testing ? args.splice(0, 2)[1] || '' : userInfo().homedir
const fast = testing && args[0] !== '--real-timing'
if (testing && !fast) args.shift()
const nodeDirectory = join(home, '.nvm/versions/node', process.version, 'bin')
const target = join(home, 'orca-tunnel-bridge')
const agents = join(home, 'Library/LaunchAgents')
const logs = join(home, 'Library/Logs/orca-headless')
const logPaths = ['out', 'err'].map(s => join(logs, `bridge.${s}.log`))
const backups = join(home, 'orca-tunnel-bridge-backups')
const destination = key => join(key === plist ? agents : target, key)
const mode = key => key === runner ? 0o700 : 0o600
const sha = data => createHash('sha256').update(data).digest('hex')
const stableMs = fast ? 500 : 6000
// The fixture advertises H=1s. Production cannot see auth_ok and must use the
// daemon's 60s clamp, NOT a local .env value or an inferred lastSeenAt rate.
const maxH = fast ? 1000 : 60000
const passiveMs = Math.max(maxH * 2.5, 15000) + 2000
const stages = []
let phase = 'arguments', logFile, interrupted = false
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { interrupted = true })

// Only allowlisted diagnostics. Never print exceptions, CLI paths, ps, launchd,
// relay replies, configuration values or excerpts from the daemon's own logs.
function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  if (logFile) try { fs.appendFileSync(logFile, line) } catch { /* don't block recovery */ }
  try { fs.writeSync(1, line) } catch { /* disconnected terminal */ }
}
function check(ok) { if (!ok) throw new Error('check failed') }
function command(bin, argv, options = {}) {
  return execFileSync(bin, argv, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000, ...options })
}
function stat(path, dir = false, permissions) {
  const s = fs.lstatSync(path)
  check(s.uid === uid && (dir ? s.isDirectory() : s.isFile() && s.nlink === 1))
  check((s.mode & 0o022) === 0)
  if (permissions !== undefined) check((s.mode & 0o7777) === permissions)
  return s
}
function noAllowACL(path) {
  const acl = command('/bin/ls', ['-lde', path]).toString().split('\n').slice(1)
  check(!acl.some(line => /\ballow\b/.test(line)))
}
function directory(path, writable = false, privateDir = false) {
  const info = stat(path, true, privateDir ? 0o700 : undefined)
  check(fs.realpathSync(path) === path)
  fs.accessSync(path, fs.constants.X_OK | (writable ? fs.constants.W_OK : 0))
  return info
}
function create(path, data, permissions = 0o600) {
  fs.writeFileSync(path, data, { flag: 'wx', mode: permissions, flush: true })
  stat(path, false, permissions)
}
function sameFile(a, b) { return a.dev === b.dev && a.ino === b.ino }
function openSafe(path, permissions) {
  const before = stat(path, false, permissions)
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const after = fs.fstatSync(fd)
    check(sameFile(before, after) && before.mode === after.mode && after.uid === uid && after.nlink === 1)
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}
function read(path, permissions) {
  const fd = openSafe(path, permissions)
  try {
    check(fs.fstatSync(fd).size <= 1024 * 1024)
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}
function versionOf(data) {
  for (const key of runtime.slice(1)) check(sha(data[key]) === hashes[key])
  const sum = sha(data[daemon])
  check(sum === hashes[daemon] || sum === previousHash)
  return sum === hashes[daemon] ? '0.3.1' : '0.3.0'
}
function syntax(data) {
  for (const key of runtime.filter(k => k.endsWith('.mjs'))) {
    command(process.execPath, ['--input-type=module', '--check'], { input: data[key] })
  }
}
function release(options) {
  const data = {}
  // A trusted local repository is required; never invoke checkout filters,
  // attributes, archives or network transports to materialize release bytes.
  const git = (...argv) => command('/usr/bin/git', ['--no-replace-objects', '-c', 'core.autocrlf=false',
    '-C', resolve(options['git-repo']), ...argv], { env: {
    PATH: '/usr/bin:/bin', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'
  } })
  if (options['git-repo']) {
    phase = 'local Git commit'
    const ref = options['git-ref'] || 'v0.3.1'
    check(git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim() === commit)
  }
  for (const key of runtime) {
    phase = `source SHA-256: ${key}`
    data[key] = options['git-repo'] ? git('cat-file', 'blob', `${commit}:${key}`)
      : fs.readFileSync(resolve(options['source-dir'], key))
    check(sha(data[key]) === hashes[key])
  }
  phase = 'node --check'
  syntax(data)
  return data
}

// BSD flock belongs to the open file description, shared by the Python child
// via fd 3. Node keeps the *same* open description until finally/exit. Never
// unlink this inode: even SIGKILL releases the kernel lock without stale PIDs.
function acquire() {
  phase = 'upgrade lock busy or unsafe (requires /usr/bin/python3)'
  const path = join(home, '.orca-tunnel-bridge-upgrade.flock')
  if (fs.lstatSync(path, { throwIfNoEntry: false })) stat(path, false, 0o600)
  const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
  const verifyLock = () => {
    const s = fs.fstatSync(fd)
    check(s.isFile() && s.nlink === 1 && s.uid === uid && (s.mode & 0o7777) === 0o600)
    noAllowACL(path)
    check(sameFile(stat(path, false, 0o600), s))
  }
  try {
    verifyLock()
    command('/usr/bin/python3', ['-I', '-B', '-c', 'import fcntl; fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)'],
      { stdio: ['ignore', 'pipe', 'pipe', fd] })
    verifyLock()
    // Migrate abandoned locks from the old script while holding the kernel
    // lock. Refuse live owners, unknown contents or links. No recursive rm.
    const legacy = join(home, '.orca-tunnel-bridge-upgrade.lock')
    const prior = fs.lstatSync(legacy, { throwIfNoEntry: false })
    if (prior) {
      stat(legacy, true, 0o700)
      const owner = join(legacy, 'pid'), reaping = join(legacy, 'reaping')
      const hasPid = fs.lstatSync(owner, { throwIfNoEntry: false })
      if (hasPid) {
        const text = read(owner, 0o600).toString().trim()
        if (text) {
          check(/^[1-9]\d*$/.test(text))
          try { process.kill(Number(text), 0); check(false) } catch (error) { check(error.code === 'ESRCH') }
        }
      }
      check(sameFile(prior, fs.lstatSync(legacy)))
      if (fs.lstatSync(reaping, { throwIfNoEntry: false })) fs.rmdirSync(reaping)
      if (hasPid) fs.unlinkSync(owner)
      fs.rmdirSync(legacy)
    }
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}

function validatePlist(input) {
  phase = 'plist lint / Label, program, working directory and log paths'
  command('/usr/bin/plutil', ['-lint', '-'], { input })
  const p = JSON.parse(command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input }))
  const allowed = ['Label', 'Program', 'ProgramArguments', 'WorkingDirectory', 'KeepAlive',
    'RunAtLoad', 'ThrottleInterval', 'StandardOutPath', 'StandardErrorPath', 'ProcessType', 'EnvironmentVariables']
  if (p.EnvironmentVariables !== undefined) {
    const env = p.EnvironmentVariables
    const approved = new Set([nodeDirectory, '/opt/homebrew/bin',
      '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    check(env && isDeepStrictEqual(Object.keys(env).sort(), ['HOME', 'PATH']) && env.HOME === home &&
      typeof env.PATH === 'string' && env.PATH.split(':').every(part => approved.has(part)))
  }
  const argv = p.ProgramArguments
  check(Object.keys(p).every(key => allowed.includes(key)) && p.Label === label &&
    (isDeepStrictEqual(argv, [destination(runner)]) || isDeepStrictEqual(argv, ['/bin/bash', destination(runner)])) &&
    (p.Program === undefined || p.Program === argv[0]) &&
    (p.WorkingDirectory === undefined || p.WorkingDirectory === target) &&
    p.StandardOutPath === logPaths[0] && p.StandardErrorPath === logPaths[1] &&
    p.KeepAlive === true && p.RunAtLoad === true && p.ThrottleInterval === 5)
  return { program: argv[0], argv, workingDirectory: p.WorkingDirectory }
}
function validateConfig(data) {
  phase = 'runner / package baseline; use trusted --restore-config if damaged'
  check(data[runner].toString().startsWith('#!') && !data[runner].includes(13))
  command('/bin/bash', ['--noprofile', '--norc', '-n'], { input: data[runner], env: { PATH: '/usr/bin:/bin' } })
  const text = data[runner].toString().trim().split('\n').map(line => line.trim()).filter(Boolean)
  check(['#!/bin/bash', '#!/usr/bin/env bash'].includes(text.shift()))
  const statements = text.flatMap(line => line.split(';').map(s => s.trim()).filter(Boolean))
  check(isDeepStrictEqual(statements, ['set -euo pipefail', 'set -a', `source "${destination('.env')}"`,
    'set +a', `exec "${process.execPath}" "${destination(daemon)}"`]))
  const pkg = JSON.parse(data['package.json'])
  const minimal = { private: true, type: 'module' }
  check(isDeepStrictEqual(pkg, minimal) || isDeepStrictEqual(pkg, { ...minimal, name: 'orca-tunnel-bridge' }))
  const definition = validatePlist(data[plist])
  phase = 'static .env format; check assignments privately'
  return { definition, probe: bridgeProbe(data['.env'], testing) }
}
function ensureLogs(repair) {
  phase = 'unsafe log path; verify real parent, ownership, ACL and 0600 via SSH'
  directory(logs, true)
  noAllowACL(logs)
  for (const path of logPaths) {
    if (!fs.lstatSync(path, { throwIfNoEntry: false })) {
      if (!repair) continue
      try { create(path, '') } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    stat(path, false, 0o600)
    noAllowACL(path)
  }
}
function preflight(manual, restoreConfig) {
  phase = 'deployment paths, ownership and permissions'
  const directories = new Map(), permissions = new Map()
  const writable = new Set([target, join(target, 'deploy/bridge'), join(target, 'src')])
  if (restoreConfig) writable.add(agents)
  for (const dir of [target, join(target, 'deploy'), join(target, 'deploy/bridge'), join(target, 'src'),
    join(home, 'Library'), join(home, 'Library/Logs'), agents]) {
    const info = directory(dir, writable.has(dir))
    noAllowACL(dir)
    directories.set(dir, info)
  }
  if (fs.existsSync(backups)) { directory(backups, true, true); noAllowACL(backups) }
  phase = 'unsafe files; verify ownership, ACL, no symlinks, .env/plist 0600 and runner 0700 via SSH; consider credential rotation'
  const present = []
  for (const key of files) {
    const path = destination(key)
    if (manual && (restoreConfig || runtime.includes(key)) && !fs.lstatSync(path, { throwIfNoEntry: false })) continue
    const info = stat(path, false, [runner, '.env', plist].includes(key) ? mode(key) : undefined)
    noAllowACL(path)
    permissions.set(key, info.mode & 0o7777)
    present.push(key)
  }
  ensureLogs(false)
  phase = 'read verified deployment files'
  const data = Object.fromEntries(present.map(key => [key, read(destination(key), permissions.get(key))]))
  let version
  phase = 'current release SHA-256'
  try { version = versionOf(data) } catch (error) {
    if (!manual) throw error
    version = 'unverified'
  }
  const validated = restoreConfig ? null : validateConfig(data)
  return { data, version, directories, permissions, validated }
}

function loadBackup(path, digest) {
  phase = 'private backup / independent manifest SHA-256'
  directory(backups, false, true)
  check(dirname(path) === backups && /^upgrade-\d{8}T\d{6}Z-\d+$/.test(basename(path)))
  for (const dir of ['', 'deploy', 'deploy/bridge', 'src']) {
    directory(join(path, dir), false, true)
    noAllowACL(join(path, dir))
  }
  const raw = read(join(path, 'manifest.json'), 0o600)
  check(sha(raw) === digest)
  const manifest = JSON.parse(raw)
  check(!manifest.forensicOnly)
  const data = {}
  for (const key of files) {
    const pathKey = join(path, key)
    noAllowACL(pathKey)
    data[key] = read(pathKey, mode(key))
    check(manifest.files[key].sha256 === sha(data[key]) && manifest.files[key].mode === mode(key).toString(8))
  }
  // No manifest can authorize arbitrary release bytes, even with a valid digest.
  check(versionOf(data) === manifest.version)
  syntax(data)
  validateConfig(data)
  return data
}
function backup({ data, version }, manual) {
  phase = 'private backup'
  if (!fs.existsSync(backups)) fs.mkdirSync(backups)
  directory(backups, true, true)
  noAllowACL(backups)
  const time = new Date().toISOString()
  const name = `upgrade-${time.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${process.pid}`
  const path = join(backups, name)
  fs.mkdirSync(path)
  logFile = join(path, 'upgrade.log')
  create(logFile, '')
  log(`Preflight passed; backup: ~/orca-tunnel-bridge-backups/${name}`)
  fs.mkdirSync(join(path, 'deploy/bridge'), { recursive: true })
  fs.mkdirSync(join(path, 'src'))
  const manifest = { time, version, files: {}, ...(manual && { forensicOnly: true }) }
  for (const [key, bytes] of Object.entries(data)) {
    create(join(path, key), bytes, mode(key))
    manifest.files[key] = { sha256: sha(bytes), mode: mode(key).toString(8) }
  }
  const raw = JSON.stringify(manifest, null, 2) + '\n'
  create(join(path, 'manifest.json'), raw)
  if (manual) { log('Current snapshot is forensic only; it will never be executed as fallback'); return }
  const verified = loadBackup(path, sha(raw))
  log(`Verified v${version} backup; record independently: --manifest-sha256 ${sha(raw)}`)
  return verified
}

// Pre-stage the reverse direction before changing anything. Only changed
// payloads are installed; no chmod or rename of unrelated live configuration.
function stage(keys, data) {
  phase = 'same-filesystem staging'
  const staged = new Map()
  for (const key of keys) {
    const dir = fs.mkdtempSync(join(dirname(destination(key)), '.bridge-stage-'))
    stages.push(dir)
    const file = join(dir, 'file.tmp')
    create(file, data[key], mode(key))
    check(sha(read(file, mode(key))) === sha(data[key]))
    staged.set(key, file)
  }
  return staged
}
function verifyRuntime(data) {
  for (const key of runtime) check(sha(read(destination(key))) === sha(data[key]))
}
// Revalidate only the affected directory chain here. A permission change in
// an unrelated LaunchAgents directory must not block a safe daemon reversal.
function checkParent(path, baseline) {
  for (let dir = dirname(path); dir !== home; dir = dirname(dir)) {
    const expected = baseline.directories.get(dir)
    const actual = directory(dir)
    check(expected && sameFile(expected, actual) && expected.mode === actual.mode)
    noAllowACL(dir)
  }
}
function checkBytes(path, permissions, digest) {
  noAllowACL(path)
  check(sha(read(path, permissions)) === digest)
}
function install(staged, incoming, current, changed) {
  phase = 'atomic replacement'
  for (const [key, file] of staged) {
    const path = destination(key)
    checkParent(path, current)
    if (current.data[key]) checkBytes(path, current.permissions.get(key), sha(current.data[key]))
    else check(!fs.lstatSync(path, { throwIfNoEntry: false }))
    const entry = { sha256: sha(incoming[key]), permissions: mode(key) }
    checkBytes(file, entry.permissions, entry.sha256)
    fs.renameSync(file, path)
    changed.set(key, entry)
    log(`Installed ${key}`)
    check(sha(read(path, entry.permissions)) === entry.sha256)
  }
  phase = 'installed release integrity'
  verifyRuntime(incoming)
}
function undo(changed, restore, original, baseline) {
  phase = 'reverse changed payloads and verify previous release'
  let failed = false
  for (const key of runtime) { // entry point first; attempt every affected file
    if (!changed.has(key)) continue
    try {
      const path = destination(key)
      const entry = changed.get(key), staged = restore.get(key)
      const digest = sha(original[key])
      checkParent(path, baseline)
      directory(dirname(staged), false, true)
      noAllowACL(dirname(staged))
      checkBytes(staged, mode(key), digest)
      // Never erase an external writer's ACL, mode or content on rollback.
      checkBytes(path, entry.permissions, entry.sha256)
      fs.renameSync(staged, path)
      changed.set(key, { permissions: mode(key), sha256: digest })
      checkBytes(path, mode(key), digest)
      log(`Restored ${key}`)
    } catch { failed = true; log(`Cannot safely reverse ${key}; check via SSH`) }
  }
  if (failed) conflict()
  try { verifyRuntime(original) } catch { conflict() }
}

function launch(argv, timeout = 10000) {
  const options = { timeout, killSignal: 'SIGKILL' }
  return testing ? command(process.execPath, [join(home, 'mock-launchctl.mjs'), ...argv], options)
    : command('/bin/launchctl', argv, options)
}
function state(timeout) {
  let text
  try { text = launch(['print', service], timeout).toString() } catch (err) {
    if (err.status === 113 && !err.code) return { loaded: false, pid: 0 }
    throw err // no GUI domain, timeout, permission error != unloaded
  }
  // launchctl print is diagnostic text, not a stable API. Match only an
  // unambiguous top-level program and complete, one-argument-per-line block.
  // Unknown/missing formats cannot authorize a kickstart. Never log the text.
  const field = name => {
    const values = [...text.matchAll(new RegExp(`^[ \\t]*${name} = (.+)$`, 'gm'))]
    return values.length === 1 ? values[0][1] : undefined
  }
  const blocks = [...text.matchAll(/^([ \t]*)arguments = \{\n([\s\S]*?)^\1\}$/gm)]
  let argv
  if (blocks.length === 1) {
    const [, indent, body] = blocks[0]
    const prefix = `${indent}\t`
    const rows = body.split('\n')
    if (rows.pop() === '' && rows.every(line => line.startsWith(prefix))) argv = rows.map(line => line.slice(prefix.length))
  }
  return { loaded: true, pid: Number(field('pid') || 0), program: field('program'), argv,
    workingDirectory: field('working directory'), out: field('stdout path'), err: field('stderr path') }
}
function verifyLoaded(loaded, expected) {
  if (!loaded.loaded) return
  phase = 'loaded LaunchAgent arguments or paths unverified; refuse restart, inspect and use trusted --restore-config'
  check(loaded.program === expected.program && isDeepStrictEqual(loaded.argv, expected.argv) &&
    loaded.workingDirectory === expected.workingDirectory && loaded.out === logPaths[0] && loaded.err === logPaths[1])
}
function bridgeIdentity(pid) {
  try {
    const row = command('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'command=']).toString().trim()
    const match = row.match(/^(\d+)\s+(.+)$/)
    return Number(match?.[1]) === uid && match[2] === `${process.execPath} ${destination(daemon)}`
  } catch { return false }
}
async function unload() {
  phase = 'bounded launchd bootout; retry trusted configuration recovery via SSH'
  const old = state()
  if (old.loaded) {
    launch(['bootout', service])
    const end = performance.now() + (fast ? 1500 : 15000)
    for (;;) {
      const remaining = Math.floor(end - performance.now())
      check(remaining > 0)
      const current = state(Math.min(10000, remaining))
      check(performance.now() < end)
      if (!current.loaded) break
      await sleep(Math.min(fast ? 75 : 300, end - performance.now()))
    }
  }
  return old
}

function bytesAt(fd, offset, count) {
  const buf = Buffer.alloc(count)
  check(fs.readSync(fd, buf, 0, count, offset) === count)
  return buf
}
function tailHash(fd, size) {
  const len = Math.min(size, 128)
  return sha(bytesAt(fd, size - len, len))
}
function offsets() {
  const cursors = []
  try {
    for (const path of logPaths) {
      const fd = openSafe(path, 0o600)
      const s = fs.fstatSync(fd)
      cursors.push({ path, fd, s, size: s.size, partial: '', tail: tailHash(fd, s.size),
        partialBoundary: s.size > 0 && bytesAt(fd, s.size - 1, 1)[0] !== 10 })
    }
    return cursors
  } catch (err) { closeLogs(cursors); throw err }
}
function closeLogs(cursors) {
  for (const cursor of cursors || []) fs.closeSync(cursor.fd)
}
function lines(cursor) {
  const { path, fd, s, size } = cursor
  const now = fs.fstatSync(fd)
  check(sameFile(stat(path, false, 0o600), s) && now.size >= size && now.size - size <= 1024 * 1024)
  check(tailHash(fd, size) === cursor.tail)
  if (now.size === size) return []
  const text = bytesAt(fd, size, now.size - size).toString()
  cursor.size = now.size
  cursor.tail = tailHash(fd, now.size)
  const parts = (cursor.partial + text).split('\n')
  cursor.partial = parts.pop()
  check(cursor.partial.length < 65536)
  if (cursor.partialBoundary && parts.length) {
    // Only search bytes appended after the offset. A previous unterminated
    // line does not invalidate a fresh connecting record at that offset.
    const prefix = parts[0].indexOf('[orca-tunnel-bridge] ')
    if (prefix < 0) parts.shift()
    else parts[0] = parts[0].slice(prefix)
    cursor.partialBoundary = false
  }
  return parts
}

async function healthy(version, timeout, configState, previous, cursors, recovery) {
  const deadline = performance.now() + timeout
  const { probe, definition } = configState
  let pid, started, registration, registeredAt, nextSample = 0, advances = 0
  let authenticated = !previous, connecting = false
  const observe = () => {
    const current = state()
    verifyLoaded(current, definition)
    phase = 'health L1: LaunchAgent program and bridge PID identity'
    if (!pid && current.pid && current.pid !== previous?.pid && bridgeIdentity(current.pid)) {
      pid = current.pid
      started = performance.now()
      log(`L1: verified bridge PID ${pid}`)
    }
    if (pid) check(current.pid === pid && bridgeIdentity(pid))
    if (recovery) return
    phase = 'health L2: fresh log evidence / authentication / heartbeat'
    lines(cursors[0])
    for (const line of lines(cursors[1])) {
      if (line.startsWith('[orca-tunnel-bridge] info: connecting ')) {
        check(!authenticated && !connecting)
        connecting = true
      } else if (line === probe.authLine) {
        check(connecting && !authenticated)
        authenticated = true
        log('L2: fresh authentication confirmed on stderr')
      } else if (/^\[orca-tunnel-bridge\] (fatal:|error:|info: reconnect in |warn: (heartbeat|soft-death|auth |connect timeout|bridge WebSocket error|bridge dial failed))/.test(line)) {
        check(false)
      }
    }
    if (!pid) phase = 'health L1: waiting for verified bridge PID'
  }
  while (performance.now() < deadline) {
    check(recovery || !interrupted)
    observe()
    const stable = pid && performance.now() - started >= stableMs
    if (recovery && stable) {
      log('L1: restored bridge process stable; network health not assumed')
      return
    }
    if (pid && authenticated && !recovery && performance.now() >= nextSample) {
      const sample = await probe.registration(version, deadline)
      if (registration) {
        check(sample.connectedAt === registration.connectedAt && sample.lastSeenAt >= registration.lastSeenAt)
        if (sample.lastSeenAt > registration.lastSeenAt) advances++
      } else {
        registeredAt = performance.now()
        log(`L2: headless registration verified; passive window ${passiveMs / 1000}s`)
      }
      registration = sample
      nextSample = performance.now() + (fast ? 350 : 1500)
      // Control pong also advances lastSeenAt. Neither fast advances nor the
      // active probe may shorten the independent passive watchdog window.
      if (stable && advances >= 2 && performance.now() - registeredAt >= passiveMs &&
          sample.age <= maxH + (fast ? 500 : 3000)) {
        observe()
        log('L1/L2: stable bridge PID, same registration and recent relay activity')
        phase = 'health L3: direct and routed orcad handshake'
        const remaining = Math.floor(deadline - performance.now())
        check(remaining > 0 && !interrupted)
        await probe.roundTrip(AbortSignal.timeout(Math.min(10000, remaining)))
        check((await probe.registration(version, deadline)).connectedAt === registration.connectedAt)
        observe()
        check(!interrupted && performance.now() <= deadline)
        log('L3: direct and relay orcad handshakes matched; connections closed')
        return
      }
    }
    await sleep(fast ? 150 : 500)
  }
  check(false)
}
class ExternalConflict extends Error {}
function conflict() {
  phase = 'external conflict: ACL, mode, link, release or configuration changed; inspect via independent SSH before any restart'
  throw new ExternalConflict()
}
// A successful reversal of our code does not authorize starting a potentially
// unsafe runner. Repeat the full gate BEFORE starting and AFTER health checks.
function executionGate(version, approved, baseline, changed, allowRotation = false) {
  try {
    const disk = preflight(false, false)
    check(disk.version === version)
    for (const key of files) {
      const entry = changed.get(key)
      check(disk.permissions.get(key) === (entry?.permissions ?? baseline.permissions.get(key)))
      if (entry) check(sha(disk.data[key]) === entry.sha256)
    }
    for (const key of config) {
      // A safe rotation can be adopted only before automatic recovery. Bind
      // subsequent checks to these exact bytes, not the obsolete backup.
      if (!allowRotation || key !== '.env') check(disk.data[key].equals(approved[key]))
    }
    return disk
  } catch { conflict() }
}
function verifyFinal(version, approved, baseline, changed) {
  executionGate(version, approved, baseline, changed)
  try {
    for (const path of logPaths) { stat(path, false, 0o600); noAllowACL(path) }
  } catch { conflict() }
}
async function runService(version, timeout, baseline, { recovery = false, unloaded, existing = false,
  changed = new Map(), approved = baseline.data, allowRotation = false } = {}) {
  const { data, validated: current } = executionGate(version, approved, baseline, changed, allowRotation)
  try { ensureLogs(true) } catch { conflict() }
  phase = 'launchd state / program'
  const old = state()
  if (unloaded) check(!old.loaded)
  verifyLoaded(old, current.definition)
  const cursors = recovery ? undefined : offsets()
  try {
    if (!existing) {
      phase = 'launchd reload'
      log(`Reload: previous PID ${(unloaded || old).pid}` + (cursors ? `; offsets ${cursors[0].size}/${cursors[1].size}` : ''))
      const start = argv => {
        verifyFinal(version, data, baseline, changed)
        phase = 'launchd reload'
        launch(argv)
      }
      if (old.loaded) {
        try { start(['kickstart', '-k', service]) } catch (err) {
          if (err instanceof ExternalConflict || state().loaded) throw err
          start(['bootstrap', domain, destination(plist)])
        }
      } else start(['bootstrap', domain, destination(plist)])
    }
    await healthy(version, timeout, current, existing ? undefined : unloaded || old, cursors, recovery)
  } finally { closeLogs(cursors) }
  verifyFinal(version, data, baseline, changed)
}

async function main() {
  check(uid !== 0 && process.platform === 'darwin' && Number(process.versions.node.split('.')[0]) >= 24)
  check(process.env.ORCA_UPGRADE_TEST_HOME === undefined)
  const str = { type: 'string' }, flag = { type: 'boolean' }
  const { values: opts } = parseArgs({ args, options: {
    'source-dir': str, 'git-repo': str, 'git-ref': str, rollback: str, 'health-timeout': str,
    'restore-config': flag, 'manifest-sha256': str, 'expected-version': str,
    'dry-run': flag, 'confirm-oob-channel': flag, force: flag, help: flag
  } })
  if (opts.help) {
    console.log(`Usage: upgrade-macos-bridge.sh [--node-version v24.MINOR.PATCH]
       (--source-dir DIR | --git-repo DIR [--git-ref v0.3.1] |
       --rollback BACKUP --manifest-sha256 OUT_OF_BAND_DIGEST [--expected-version v0.3.0|v0.3.1] [--restore-config])
       (--dry-run | --confirm-oob-channel) [--health-timeout SECONDS] [--force]
Default 240s, minimum 180s; passive observation 152s. Verify independent SSH first.
Same-version recovery requires explicit --force; it is not a downgrade.
Rollback restores pinned payloads ONLY. --restore-config also restores credentials,
runner, deployment package and plist, unloading and bootstrapping the service.`)
    return
  }
  const dry = opts['dry-run'], manual = opts.rollback, full = Boolean(opts['restore-config'])
  const digest = opts['manifest-sha256']?.toLowerCase(), expected = opts['expected-version']
  const timeout = Number(opts['health-timeout'] ?? '240') * 1000
  check([opts['source-dir'], opts['git-repo'], manual].filter(Boolean).length === 1)
  check(!opts['git-ref'] || opts['git-repo'])
  phase = 'every rollback requires an independently retained --manifest-sha256'
  if (manual) check(digest && /^[a-f0-9]{64}$/.test(digest))
  else check(!full && digest === undefined && expected === undefined)
  phase = 'invalid health budget; minimum 180s, recommended 240s'
  check(Number.isSafeInteger(timeout) && timeout > stableMs && timeout <= 3600000 && (fast || timeout >= 180000))
  phase = 'user home / test isolation'
  check(home === process.env.HOME)
  if (testing) {
    check(dirname(home) === fs.realpathSync(tmpdir()) && /^bridge-test-[a-zA-Z0-9]+$/.test(basename(home)))
    stat(join(home, 'mock-launchctl.mjs'), false, 0o600)
  }
  if (!testing) check(process.execPath === join(nodeDirectory, 'node') && /^v24\.\d+\.\d+$/.test(process.version))
  directory(home, true, testing)
  if (!dry) {
    phase = 'explicit --confirm-oob-channel required'
    check(opts['confirm-oob-channel'])
    phase = 'local SSH listener (port 22)'
    if (!testing) command('/usr/bin/nc', ['-z', '-G', '3', '127.0.0.1', '22'])
  }
  const incoming = manual ? loadBackup(resolve(manual), digest) : release(opts)
  const desired = versionOf(incoming)
  phase = 'backup does not match --expected-version'
  check(expected === undefined || expected === `v${desired}`)
  const checkTarget = current => {
    phase = `already at target v${desired}; use --force only for intentional same-version recovery`
    check(!manual || current.version !== desired || opts.force)
  }
  // Identical safety checks before reading credentials or writing even a lock.
  const initial = preflight(manual, full)
  checkTarget(initial)
  log(`Runtime SHA-256: ${initial.version} -> verified v${desired}`)
  if (dry) { log('Dry run: verified; no writes, reload or live probes'); return }
  const lock = acquire()
  try {
    const current = preflight(manual, full)
    checkTarget(current)
    // Refuse stale cached definitions BEFORE any payload is replaced. A full
    // trusted restore instead unloads the old definition before installing.
    if (!full) verifyLoaded(state(), current.validated.definition)
    if (!manual && current.version === desired && !opts.force) {
      await runService(desired, timeout, current, { existing: true })
      log('已是 v0.3.1 且健康')
      return
    }
    check(!interrupted)
    const original = backup(current, manual)
    const keys = [...runtime.slice(1), daemon].filter(key => !current.data[key]?.equals(incoming[key]))
    const restore = manual ? null : stage(keys, original)
    // Full restoration installs the plist last, only after confirmed bootout.
    const forward = stage(full ? [...keys, ...config] : keys, incoming)
    const changed = new Map()
    const recoveryTimeout = Math.min(30000, Math.max(timeout, stableMs + 3000))
    let installed = false
    check(!interrupted)
    try {
      const unloaded = full ? await unload() : undefined
      install(forward, incoming, current, changed)
      installed = true
      await runService(desired, manual ? recoveryTimeout : timeout, current,
        { recovery: Boolean(manual), unloaded, changed, approved: full ? incoming : current.data })
      const operation = !manual ? 'Upgrade' : current.version === desired ? 'Same-version recovery' : 'Manual rollback'
      log(`${operation} to v${desired} succeeded`)
    } catch (error) {
      process.exitCode = 1
      if (error instanceof ExternalConflict) {
        log(`CRITICAL: ${phase}; no external changes overwritten`)
        return
      }
      if (manual) {
        log(`CRITICAL: manual restoration failed (${phase}); do not execute the forensic snapshot; inspect via SSH and retry the original trusted backup`)
        return
      }
      if (!installed && !changed.size) {
        log(`FAILED: ${phase}; no payload changed, no reload`)
        return
      }
      log(`FAILED: ${phase}; automatic rollback to v${current.version} starting`)
      try {
        undo(changed, restore, original, current)
        await runService(current.version, recoveryTimeout, current,
          { recovery: true, changed, allowRotation: true })
        log(`Automatic rollback succeeded: v${current.version} restored and running`)
      } catch {
        log(`CRITICAL: automatic rollback failed (${phase}); use independent SSH and retained backup`)
      }
    }
  } finally {
    for (const dir of stages) {
      try { fs.rmSync(dir, { recursive: true }) } catch { log('WARNING: private staging cleanup failed') }
    }
    fs.closeSync(lock)
  }
}
try { await main() } catch {
  log(`Aborted: ${phase}. See --help.`)
  process.exitCode = 1
}
// Native WS has no terminate(); a stalled peer cannot outlive this CLI.
process.exit(process.exitCode ?? 0)
