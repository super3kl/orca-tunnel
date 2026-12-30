import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Only release versions belong here. Compatibility floors, the plugin ID cutoff
// and the pinned macOS bridge upgrader are intentionally independent.
const jsonVersion = text => JSON.parse(text).version
function declaration(pattern) {
  return (text, file) => {
    const matches = [...text.matchAll(pattern)]
    assert.equal(matches.length, 1, file + ' must declare exactly one release version')
    return matches[0][1]
  }
}
const componentVersion = declaration(/^const VERSION = ['"]([^'"]+)['"];?\s*$/gm)
const fields = {
  'orca-plugin.json': jsonVersion,
  'package.json': jsonVersion,
  'server/package.json': jsonVersion,
  'src/protocol.ts': declaration(/^export const PLUGIN_VERSION = ['"]([^'"]+)['"];?\s*$/gm),
  'server/relay-server.mjs': componentVersion,
  'deploy/bridge/bridge-daemon.mjs': componentVersion,
  'deploy/vps/install-vps.sh': declaration(/^[ \t]*EXPECTED_VERSION="\$\{ORCA_TUNNEL_EXPECTED_VERSION:-([^}]+)\}"\s*$/gm),
  'deploy/vps/docker-compose.yml': declaration(/^ +image: +orca-tunnel:([^\s#]+)\s*$/gm)
}

function check(files) {
  const expected = jsonVersion(files['orca-plugin.json'])
  assert.match(expected, /^\d+\.\d+\.\d+$/, 'orca-plugin.json must declare a release version')
  for (const [file, read] of Object.entries(fields)) {
    assert.equal(read(files[file], file), expected, file + ' version differs from orca-plugin.json')
  }
  return expected
}

const files = Object.fromEntries(Object.keys(fields).map(file =>
  [file, readFileSync(new URL('../' + file, import.meta.url), 'utf8')]
))
const version = check(files)
console.log('Release versions match across %d files (%s)', Object.keys(files).length, version)

if (process.argv.includes('--test')) {
  // Simulate a missed release edit in each file without changing the checkout.
  for (const [file, text] of Object.entries(files)) {
    const changed = text.replaceAll(version, version + '0')
    assert.throws(() => check({ ...files, [file]: changed }), /version differs/, file)
  }
  const compose = 'deploy/vps/docker-compose.yml'
  assert.throws(() => check({ ...files, [compose]: '' }), /exactly one/)
  assert.throws(() => check({ ...files, [compose]: files[compose].repeat(2) }), /exactly one/)
  console.log('Rejected all version drifts and missing or duplicate relay image tags')
}
