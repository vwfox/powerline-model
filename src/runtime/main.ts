/**
 * Powerline bridge: polls the HomePlug AV network, assesses coordinator and
 * throughput, keeps the result as EObjects of powerline.ecore and serves
 * them over a small read-only HTTP API (and registers them with DDSR).
 *
 *   GET /devices          network and all adapters with their current state
 *   GET /devices/<name>   one device (id, MAC or display name)
 *
 * The adapters only answer untagged management frames (EtherType 0x88E1),
 * which the host of this bridge cannot send. The router next to an adapter
 * can: the bridge runs plctool there through a restricted SSH key whose
 * forced command knows exactly two verbs, 'status' and 'upload' (see README).
 * plctool lives in the router's /tmp only; after a router reboot the bridge
 * uploads it again (the router checks its SHA-256).
 *
 * Before every poll the bridge sends a short ping burst with large payload
 * to the probe address of each adapter, so that the measured links leave the
 * ROBO fallback (rates read 9 Mbit/s on idle links).
 *
 * Environment:
 *   PLC_ROUTER        ssh target running the forced command  (default from config, root@192.168.50.3)
 *   PLC_SSH_KEY       private key                            (default ~/.ssh/plc_bridge_ed25519); in the
 *                     portal the secret plc_ssh_key, see usableKey()
 *   PLC_CONFIG        adapter names and probes               (default ../../config/adapters.json)
 *   PLC_TOOL          plctool binary for the router          (default ../../bin/plctool-mipsel)
 *   PLC_FIXTURE       render a saved 'status' output instead of polling (no ssh, no probes)
 *   POLL_INTERVAL     seconds between polls                  (default 60)
 *   PROBE_COUNT       pings per probe address, 0 disables    (default 200, 10 ms apart, 1400 bytes)
 *   MODEL_DIR         model directory                        (default ../../model)
 *   HTTP_PORT         default 8093
 *   DDSR_BROKER       broker REST root; when set, devices are registered there
 *   DDSR_ADVERTISE    base URL consumers use to reach this API
 *   DDSR_TOKEN_URI …  in the portal: the token of the application's own client, see portal.ts
 *
 * Empty values count as unset (a package passes an empty setting as "").
 */
import { execFile, spawn } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { assess, type AdapterConfig, type NetworkState, type ProbeResult } from './assess.ts';
import { DdsrRegistration } from './ddsr.ts';
import { Bearer, portalFromEnv } from './portal.ts';
import { displayName, loadModels, PowerlineDevices, toJson, type PowerlineDevice } from './model.ts';
import { parseStatus } from './plctool.ts';
import { usableKey } from './key.ts';

const root = new URL('../..', import.meta.url).pathname;
const env = (key: string, fallback: string): string => process.env[key] || fallback;
const modelDir = env('MODEL_DIR', join(root, 'model'));
const models = loadModels(modelDir);
const config = JSON.parse(readFileSync(env('PLC_CONFIG', join(root, 'config/adapters.json')), 'utf8')) as
  { router: string; adapters: Record<string, AdapterConfig> };
const router = env('PLC_ROUTER', config.router);
const sshKey = usableKey(env('PLC_SSH_KEY', join(homedir(), '.ssh/plc_bridge_ed25519')));
const tool = env('PLC_TOOL', join(root, 'bin/plctool-mipsel'));
const pollInterval = Number(env('POLL_INTERVAL', '60')) * 1000;
const probeCount = Number(env('PROBE_COUNT', '200'));
const port = Number(env('HTTP_PORT', '8093'));

const SSH_ARGS = ['-i', sshKey, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', router];

/** Runs the forced command on the router; resolves with stdout and the exit code. */
function ssh(verb: string, input?: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn('ssh', [...SSH_ARGS, verb], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }); });
    if (input) createReadStream(input).pipe(child.stdin);
    else child.stdin.end();
  });
}

/** Ping burst with large payload; 'ping' needs no root for 10 ms intervals on Debian. */
function probe(host: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile('ping', ['-q', '-n', '-s', '1400', '-i', '0.01', '-W', '1', '-c', String(probeCount), host], { timeout: 30000 }, (_e, stdout) => {
      const loss = stdout.match(/([\d.]+)% packet loss/);
      const rtt = stdout.match(/= [\d.]+\/([\d.]+)\//);
      resolve({ loss: loss ? Number(loss[1]) : 100, rtt: rtt ? Number(rtt[1]) : undefined });
    });
  });
}

async function poll(): Promise<{ text: string; probes: Map<string, ProbeResult> } | { error: string }> {
  if (process.env.PLC_FIXTURE) return { text: readFileSync(process.env.PLC_FIXTURE, 'utf8'), probes: new Map() };
  const hosts = probeCount > 0 ? [...new Set(Object.values(config.adapters).map((a) => a.probe).filter((h): h is string => !!h))] : [];
  const results = await Promise.all(hosts.map(probe));
  const probes = new Map(hosts.map((h, i) => [h, results[i]]));
  let result = await ssh('status');
  if (result.code === 3) {
    console.log(`plctool missing on ${router} (router rebooted?), uploading ${tool}`);
    const upload = await ssh('upload', tool);
    if (upload.code !== 0) return { error: `upload of plctool to ${router} refused (exit ${upload.code}): ${upload.err.trim()}` };
    result = await ssh('status');
  }
  if (result.code !== 0) return { error: `ssh ${router} status: exit ${result.code} ${result.err.trim()}` };
  return { text: result.out, probes };
}

const devices = new PowerlineDevices(models);

let registration: DdsrRegistration | null = null;
if (process.env.DDSR_BROKER) {
  const access = portalFromEnv();
  const ip = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address ?? 'localhost';
  registration = new DdsrRegistration(modelDir, models.powerline, {
    broker: process.env.DDSR_BROKER, advertisedHost: env('DDSR_ADVERTISE', `http://${ip}:${port}`),
    provider: access?.clientId ?? 'powerline-bridge', requestor: access?.clientId ?? 'powerline-bridge',
    bearer: new Bearer(access), issuer: access?.issuer, audience: access?.audience,
  });
  if (access) console.log(`DDSR: registering as client ${access.clientId} at ${process.env.DDSR_BROKER}`);
}
const register = (device: PowerlineDevice): void => {
  if (!registration) return;
  registration.register(device)
    .then((contracts) => console.log(`DDSR: ${device.id} registered as "${displayName(device)}" (${contracts.join(', ')})`))
    .catch((e) => {
      console.warn(`DDSR registration of ${device.id} failed, retrying in 30 s: ${(e as Error).message}`);
      setTimeout(() => register(device), 30000);
    });
};
devices.onDevice = (device) => {
  console.log(`device: ${device.id}`);
  // Registered after the first update, when the name is set.
  setTimeout(() => register(device), 1000);
};

let last: NetworkState | undefined;
let lastError: string | undefined;

/** Logs only what changed: coordinator, health of network and adapters. */
function logChanges(state: NetworkState): void {
  if (state.coordinatorMac !== last?.coordinatorMac) {
    console.log(`coordinator: ${state.coordinatorName ?? 'none'} (${state.coordinatorMac ?? '-'}, TEI ${state.coordinatorTei ?? '-'})`
      + (last?.coordinatorMac ? `, was ${last.coordinatorName}` : ''));
  }
  if (state.health !== last?.health || state.findings.join() !== last?.findings.join()) {
    console.log(`network ${state.health}: ${state.goodCount}/${state.adapterCount} adapters good${state.findings.length ? ' - ' + state.findings.join('; ') : ''}`);
  }
  for (const a of state.adapters) {
    const before = last?.adapters.find((b) => b.mac === a.mac);
    if (a.health !== before?.health) {
      console.log(`  ${a.name} ${a.health}: out ${a.sendRate} / in ${a.receiveRate} Mbit/s${a.findings.length ? ' - ' + a.findings.join('; ') : ''}`);
    }
  }
}

async function cycle(): Promise<void> {
  const time = new Date().toISOString();
  try {
    const result = await poll();
    if ('error' in result) {
      if (result.error !== lastError) console.warn(result.error);
      lastError = result.error;
      // Keep the last rates, but say why they are stale.
      const network = [...devices.devices.values()].find((d) => d.kind === 'network');
      if (network && last) devices.update({ ...last, health: 'UNKNOWN', findings: [`no fresh data: ${result.error}`] }, time);
      return;
    }
    if (lastError) console.log('router reachable again');
    lastError = undefined;
    const state = assess(parseStatus(result.text), config.adapters, models.rules, result.probes);
    devices.update(state, time);
    logChanges(state);
    last = state;
  } catch (e) {
    console.warn(`poll failed: ${(e as Error).message}`);
  }
}

const server = createServer((req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body, null, 1));
  };
  try {
    const parts = decodeURIComponent(new URL(req.url!, 'http://x').pathname).split('/').filter(Boolean);
    if (parts[0] !== 'devices') return reply(404, { error: 'not found' });
    if (req.method !== 'GET') return reply(405, { error: 'read only' });
    const view = (d: PowerlineDevice) => ({ name: displayName(d), model: d.object.eClass().getName(), state: toJson(d.object) });
    if (parts.length === 1) return reply(200, Object.fromEntries([...devices.devices.values()].map((d) => [d.id, view(d)])));
    const device = devices.find(parts[1]);
    if (!device) return reply(404, { error: `unknown device ${parts[1]}` });
    if (parts.length === 2) return reply(200, view(device));
    reply(404, { error: 'not found' });
  } catch (error) {
    reply(500, { error: (error as Error).message });
  }
});
server.listen(port, () => console.log(`HTTP API on port ${port}, polling ${process.env.PLC_FIXTURE || router} every ${pollInterval / 1000} s`));

let timer: NodeJS.Timeout | undefined;
let stopped = false;
const loop = async (): Promise<void> => {
  await cycle();
  if (!stopped) timer = setTimeout(loop, pollInterval);
};
loop();

const shutdown = async (): Promise<void> => {
  stopped = true;
  clearTimeout(timer);
  await registration?.withdraw().catch(() => {});
  server.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
