import { isIPv4 } from 'net';
import { SBX_NETWORKS } from './config';

type DockerResult = { status: number | null; stdout: string; stderr: string; error?: Error };
type Docker = (args: string[], timeout?: number) => DockerResult;
type SandboxNetwork = typeof SBX_NETWORKS[number];
type Networks = Record<string, { IPAddress?: string }>;
const exhausted = /no available IPv4 addresses|no available addresses on this pool/i;

export function sandboxEndpoint(networks: Networks | null | undefined) {
  for (const network of SBX_NETWORKS) {
    const ip = networks?.[network.name]?.IPAddress;
    if (ip && isIPv4(ip)) return { network: network.name, ip };
  }
  return null;
}

export function inspectSandboxNetwork(docker: Docker, network: SandboxNetwork) {
  const command = ['network', 'inspect', network.name];
  let result = docker(command);
  if (result.status !== 0 && /not found|no such network/i.test(result.stderr)) {
    docker(['network', 'create', '--driver', 'bridge', '--subnet', network.subnet, '--gateway', network.gateway,
      '--opt', 'com.docker.network.bridge.enable_icc=false', network.name]);
    result = docker(command);
  }
  if (result.status !== 0) throw new Error(`无法检查沙箱网络 ${network.name}: ${result.stderr || result.error?.message}`);
  const [actual] = JSON.parse(result.stdout);
  if (actual?.Driver !== 'bridge' || actual.Options?.['com.docker.network.bridge.enable_icc'] !== 'false' ||
      !actual.IPAM?.Config?.some((config: { Subnet?: string; Gateway?: string }) =>
        config.Subnet === network.subnet && config.Gateway === network.gateway)) {
    throw new Error(`沙箱网络 ${network.name} 配置不匹配，拒绝使用`);
  }
  return actual.Containers || {};
}

export function withSandboxAddress(docker: Docker, provision: (network: string) => DockerResult): DockerResult {
  for (const network of SBX_NETWORKS) {
    if (Object.keys(inspectSandboxNetwork(docker, network)).length >= network.capacity) continue;
    const result = provision(network.name);
    if (result.status === 0 || !exhausted.test(result.stderr)) return result;
  }
  throw new Error('沙箱 IPv4 地址池已满');
}

export function startWithSandboxAddress(docker: Docker, containerId: string, networks: Networks | null): DockerResult {
  const attached = Object.keys(networks || {});
  if (attached.some((name) => !SBX_NETWORKS.some((network) => network.name === name))) {
    throw new Error('拒绝启动连接至非托管网络的用户沙箱');
  }
  if (attached.length) {
    const failure = docker(['start', containerId]);
    if (failure.status === 0 || (!/address (?:is )?already in use/i.test(failure.stderr) && !exhausted.test(failure.stderr))) return failure;
  }
  for (const name of attached) {
    const disconnected = docker(['network', 'disconnect', '-f', name, containerId]);
    if (disconnected.status !== 0) return disconnected;
  }
  return withSandboxAddress(docker, (network) => {
    const connected = docker(['network', 'connect', network, containerId]);
    if (connected.status !== 0) return connected;
    const started = docker(['start', containerId]);
    if (started.status !== 0 && exhausted.test(started.stderr)) {
      const disconnected = docker(['network', 'disconnect', '-f', network, containerId]);
      if (disconnected.status !== 0) throw new Error(`无法清理未启动沙箱的网络: ${disconnected.stderr}`);
    }
    return started;
  });
}
