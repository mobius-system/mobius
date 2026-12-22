const assert = require('node:assert/strict');
const { SBX_NETWORKS } = require('../backend/services/user-isolation/config');
const { sandboxEndpoint, startWithSandboxAddress, withSandboxAddress } = require('../backend/services/user-isolation/network');

const [legacy, expanded] = SBX_NETWORKS;
const ok = { status: 0, stdout: '', stderr: '' };
const failure = (stderr) => ({ ...ok, status: 1, stderr });
const network = (spec, count) => ({ ...ok, stdout: JSON.stringify([{
  Driver: 'bridge', Options: { 'com.docker.network.bridge.enable_icc': 'false' },
  IPAM: { Config: [{ Subnet: spec.subnet, Gateway: spec.gateway }] },
  Containers: Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index), {}])),
}]) });

assert.equal(SBX_NETWORKS.reduce((total, spec) => total + spec.capacity, 0), 1274);
const inspect = (args) => {
  assert.deepEqual(args.slice(0, 2), ['network', 'inspect']);
  return args[2] === legacy.name ? network(legacy, 253) : network(expanded, 770);
};
assert.equal(withSandboxAddress(inspect, (name) => {
  assert.equal(name, expanded.name);
  return ok;
}), ok);
assert.throws(() => withSandboxAddress((args) => {
  const spec = SBX_NETWORKS.find(({ name }) => name === args[2]);
  return network(spec, spec.capacity);
}, () => assert.fail('full networks must not be used')), /地址池已满/);

assert.deepEqual(sandboxEndpoint({ [legacy.name]: { IPAddress: '' }, [expanded.name]: { IPAddress: '172.28.4.2' } }), {
  network: expanded.name, ip: '172.28.4.2',
});
assert.equal(sandboxEndpoint({ bridge: { IPAddress: '172.17.0.3' } }), null);

const commands = [];
const result = startWithSandboxAddress((args) => {
  if (args[1] === 'inspect') return inspect(args);
  commands.push(args);
  return commands.length === 1 ? failure('Address already in use') : ok;
}, 'existing-container-id', { [legacy.name]: {} });
assert.equal(result, ok);
assert.deepEqual(commands, [
  ['start', 'existing-container-id'],
  ['network', 'disconnect', '-f', legacy.name, 'existing-container-id'],
  ['network', 'connect', expanded.name, 'existing-container-id'],
  ['start', 'existing-container-id'],
]);

const unrelated = failure('OCI runtime failure');
assert.equal(startWithSandboxAddress((args) => {
  assert.deepEqual(args, ['start', 'existing-container-id']);
  return unrelated;
}, 'existing-container-id', { [legacy.name]: {} }), unrelated);

const attempted = [];
assert.equal(withSandboxAddress((args) => network(SBX_NETWORKS.find(({ name }) => name === args[2]), 0), (name) => {
  attempted.push(name);
  return name === legacy.name ? failure('no available IPv4 addresses on this network') : ok;
}), ok);
assert.deepEqual(attempted, [legacy.name, expanded.name]);
console.log('sandbox address tests passed');
