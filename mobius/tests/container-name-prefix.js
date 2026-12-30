const assert = require('node:assert/strict');
const fs = require('node:fs');

// config.ts reads CONTAINER_NAME_PREFIX once at import, so every case reloads it under a fresh value
const configPath = require.resolve('../backend/services/user-isolation/config');
function loadWith(value) {
  if (value === undefined) delete process.env.CONTAINER_NAME_PREFIX; else process.env.CONTAINER_NAME_PREFIX = value;
  delete require.cache[configPath];
  return require(configPath);
}

// unset: the fixed default, user sandboxes and extension guest sandboxes both live under it
{
  const c = loadWith(undefined);
  assert.equal(c.CONTAINER_NAME_PREFIX, 'mobius-sandbox-');
  assert.equal(c.containerNameFor('u-1'), 'mobius-sandbox-u-1');
  assert.equal(c.containerNameFor('bad id!'), 'mobius-sandbox-bad_id_');
  assert.equal(c.containerNameFor(''), 'mobius-sandbox-anonymous');
  assert.equal(c.containerNameFilter(), '^mobius-sandbox-');
  assert.equal(c.containerNameFilter('ext-'), '^mobius-sandbox-ext-');
}

// explicit values: a missing trailing "-" is added and characters outside [A-Za-z0-9_.-] are dropped
{
  const c = loadWith('second-box');
  assert.equal(c.CONTAINER_NAME_PREFIX, 'second-box-');
  assert.equal(c.containerNameFor('alice'), 'second-box-alice');
  assert.equal(c.containerNameFilter('ext-'), '^second-box-ext-');
  const d = loadWith(' two.instances/on/host ');
  assert.equal(d.CONTAINER_NAME_PREFIX, 'two.instancesonhost-');
  assert.equal(d.containerNameFor('bob'), 'two.instancesonhost-bob');
  // the dot is escaped so the docker name filter cannot match a sibling instance by wildcard
  assert.equal(d.containerNameFilter(), '^two\\.instancesonhost-');
  const e = loadWith('///');
  assert.equal(e.CONTAINER_NAME_PREFIX, 'mobius-sandbox-');
}

// the three env gates must carry the key, otherwise start.py and the pm2 apps never agree with this module
{
  assert.match(fs.readFileSync(require.resolve('../../boot_utils.py'), 'utf8'), /"CONTAINER_NAME_PREFIX"/);
  assert.match(fs.readFileSync(require.resolve('../ecosystem.config.js'), 'utf8'), /'CONTAINER_NAME_PREFIX'/);
  assert.match(fs.readFileSync(require.resolve('../backend/config.js'), 'utf8'),
    /CONTAINER_NAME_PREFIX = process\.env\.CONTAINER_NAME_PREFIX \|\| 'mobius-sandbox-'/);
  assert.match(fs.readFileSync(require.resolve('../../.env.default'), 'utf8'), /^CONTAINER_NAME_PREFIX=mobius-sandbox-$/m);
}

console.log('container-name-prefix: ok');
