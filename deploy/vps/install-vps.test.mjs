import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orca-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'checkout')
  const prefix = join(root, 'relay')
  const bin = join(root, 'bin')
  const script = join(repo, 'deploy/vps/install-vps.sh')
  mkdirSync(dirname(script), { recursive: true })
  mkdirSync(bin)
  relay(repo)
  writeFileSync(join(repo, 'server/package.json'), '{"version":"1.2.3"}')
  writeFileSync(join(repo, 'server/package-lock.json'), '{}')
  // Redirect fixed system paths in a disposable copy only. Never inherit host
  // credentials or invoke the real service manager, network or package manager.
  const source = readFileSync(new URL('./install-vps.sh', import.meta.url), 'utf8')
    .replaceAll('/etc/orca-tunnel', '$TMPDIR/etc')
    .replaceAll('/etc/systemd/system', '$TMPDIR')
  writeFileSync(script, source)
  copyFileSync(new URL('./orca-tunnel.service.example', import.meta.url), join(dirname(script), 'orca-tunnel.service.example'))
  function stub(name, body) {
    writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 })
  }
  stub('systemctl', 'exit 0')
  stub('sleep', 'exit 0')
  stub('git', [
    'case "$1" in check-ref-format) exit 0;; esac',
    'case "$3" in',
    '  fetch) exit 0;;',
    '  rev-parse) echo fixture;;',
    '  archive) tar -C "$2" -cf - src server;;',
    '  *) exit 1;;',
    'esac'
  ].join('\n'))
  stub('npm', [
    'test "$*" = "ci --omit=dev --ignore-scripts"',
    'test -s package-lock.json',
    'test -z "${ORCA_TUNNEL_TOKEN:-}"',
    'touch .installed'
  ].join('\n'))
  stub('curl', 'echo \'{"ok":true,"version":"1.2.3"}\'')
  function run(dir, ...args) {
    const result = spawnSync('bash', [script, '--prefix', dir, '--ref', 'main', ...args], {
      cwd: root, encoding: 'utf8', timeout: 10000,
      env: { TMPDIR: root, PATH: bin + ':' + process.env.PATH, ORCA_TUNNEL_TOKEN: 'x'.repeat(32) }
    })
    assert.ifError(result.error)
    return result
  }
  return { root, repo, prefix, run, stub }
}

function relay(dir) {
  for (const file of ['server/relay-server.mjs', 'src/wire.mjs']) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), '// relay fixture\n')
  }
}

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name)
    const info = lstatSync(path)
    return [name, info.ino, info.mode, info.mtimeMs, info.isFile() && readFileSync(path, 'utf8')]
  })
}

function refuses(sandbox, prefix, reason) {
  const before = snapshot(sandbox.root)
  for (const flags of [['--dry-run'], []]) {
    const result = sandbox.run(prefix, '--upgrade', ...flags)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, reason)
    assert.deepEqual(snapshot(sandbox.root), before)
  }
}

test('upgrade dry-run accepts a legacy relay without creating a marker', t => {
  const { root, prefix, run } = fixture(t)
  relay(prefix)
  const before = snapshot(root)
  const result = run(prefix + '/', '--upgrade', '--dry-run')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /done \(upgrade dry-run\)/)
  assert.deepEqual(snapshot(root), before)
})

for (const file of [
  'bridge-daemon.mjs', 'deploy/bridge/bridge-daemon.mjs', 'orca-tunnel-bridge.env',
  'src/bridge-daemon.mjs', 'server/orca-tunnel-bridge.env', 'notes', '.hidden', 'deploy'
]) {
  test('refuses to move a relay containing ' + file, t => {
    const sandbox = fixture(t)
    const { prefix } = sandbox
    relay(prefix)
    writeFileSync(join(prefix, '.orca-tunnel-component'), 'relay\n')
    mkdirSync(dirname(join(prefix, file)), { recursive: true })
    writeFileSync(join(prefix, file), 'keep me')
    refuses(sandbox, prefix, file.includes('bridge') ? /separate directories/ : /move unrelated files manually/)
  })
}

test('rejects root and top-level paths before inspecting their contents', t => {
  const sandbox = fixture(t)
  refuses(sandbox, '/', /invalid prefix/)
  refuses(sandbox, '///', /root and top-level/)
  refuses(sandbox, '/orca-test-top-level', /root and top-level/)
})

test('does not follow linked directories or markers', t => {
  const sandbox = fixture(t)
  const { prefix, repo } = sandbox
  relay(prefix)
  symlinkSync(repo, join(prefix, 'deploy'))
  refuses(sandbox, prefix, /unexpected entry "deploy"/)
  rmSync(join(prefix, 'deploy'))
  symlinkSync('src/wire.mjs', join(prefix, '.orca-tunnel-component'))
  refuses(sandbox, prefix, /invalid component marker/)
})

test('refuses symlink prefixes, including trailing slashes and dot components', t => {
  const sandbox = fixture(t)
  relay(sandbox.prefix)
  const link = join(sandbox.root, 'link')
  symlinkSync(sandbox.prefix, link)
  refuses(sandbox, link, /symbolic link/)
  refuses(sandbox, link + '/./', /symbolic link/)
})

test('refuses the source checkout, its parent and a child under an aliased parent', t => {
  const sandbox = fixture(t)
  const { root, repo } = sandbox
  const alias = join(root, 'alias')
  symlinkSync(repo, alias)
  relay(join(repo, 'nested'))
  for (const dir of [repo, root, join(alias, 'nested')]) refuses(sandbox, dir, /overlaps the source/)
})

test('refuses a missing directory, missing or linked core files and a foreign marker', t => {
  const sandbox = fixture(t)
  const { prefix } = sandbox
  refuses(sandbox, prefix, /existing relay directory/)
  mkdirSync(prefix)
  refuses(sandbox, prefix, /missing or linked relay file/)
  relay(prefix)
  const wire = join(prefix, 'src/wire.mjs')
  rmSync(wire)
  symlinkSync('../server/relay-server.mjs', wire)
  refuses(sandbox, prefix, /missing or linked relay file/)
  writeFileSync(join(prefix, '.orca-tunnel-component'), 'bridge\n')
  refuses(sandbox, prefix, /invalid component marker/)
})

test('fresh install and staged upgrade use the lockfile and write a read-only relay marker', t => {
  const { prefix, run } = fixture(t)
  const preview = run(prefix, '--dry-run', '--token', 'y'.repeat(32))
  assert.equal(preview.status, 0, preview.stderr)
  assert.doesNotMatch(preview.stdout, /y{32}/)
  assert.match(preview.stdout, /npm ci --omit=dev --ignore-scripts/)
  for (const args of [[], ['--upgrade']]) {
    const result = run(prefix, ...args)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(lstatSync(join(prefix, 'server/.installed')).isFile())
    const marker = join(prefix, '.orca-tunnel-component')
    assert.equal(readFileSync(marker, 'utf8'), 'relay\n')
    assert.equal(lstatSync(marker).mode & 0o777, 0o444)
  }
})

test('checks the live directory again if files appear while installing dependencies', t => {
  const { root, prefix, run, stub } = fixture(t)
  const fresh = run(prefix)
  assert.equal(fresh.status, 0, fresh.stderr)
  const original = lstatSync(prefix).ino
  stub('npm', 'echo keep > "$TMPDIR/relay/notes"')
  const result = run(prefix, '--upgrade')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unexpected entry "notes"/)
  assert.equal(lstatSync(prefix).ino, original)
  assert.equal(readFileSync(join(prefix, 'notes'), 'utf8'), 'keep\n')
  assert.ok(!readdirSync(root).some(name => /^relay\.(bak|staging)\./.test(name)))
})
