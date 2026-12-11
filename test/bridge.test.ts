import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assess } from '../src/runtime/assess.ts';
import { DdsrRegistration } from '../src/runtime/ddsr.ts';
import { loadModels, PowerlineDevices, toJson } from '../src/runtime/model.ts';
import { parseStatus, type PlcStatus } from '../src/runtime/plctool.ts';

const dir = import.meta.dirname;
const models = loadModels(join(dir, '../model'));
const config = JSON.parse(readFileSync(join(dir, '../config/adapters.json'), 'utf8')).adapters;
const fixture = readFileSync(join(dir, 'fixtures/status-2026-11-10.txt'), 'utf8');
const rules = models.rules;

const R16 = '98:48:27:27:18:49';
const C4 = 'C4:71:54:59:90:F6';
const AE = '40:AE:30:30:E2:2B';

/** Small synthetic network: A is CCo, B and C stations; rates as given. */
function net(links: [string, string, number, number][], cco = 'A'): PlcStatus {
  const macs: Record<string, string> = { A: '00:00:00:00:00:0A', B: '00:00:00:00:00:0B', C: '00:00:00:00:00:0C' };
  const reporters = [...new Set(links.map((l) => l[0]))];
  return {
    firmware: new Map(),
    reports: reporters.map((r) => ({
      mac: macs[r], nid: 'AA:BB:CC:DD:EE:FF:00', snid: 1, role: r === cco ? 'CCO' as const : 'STA' as const, ccoMac: macs[cco],
      stations: links.filter((l) => l[0] === r).map((l) => ({ mac: macs[l[1]], tei: 1, bda: '', tx: l[2], rx: l[3] })),
    })),
  };
}

test('the rules come from the model annotation', () => {
  assert.deepEqual(rules, { goodRate: 50, idleRate: 9 });
});

test('parses versions and network info of the real capture', () => {
  const s = parseStatus(fixture);
  assert.equal(s.firmware.size, 4);
  assert.equal(s.reports.length, 4);
  const cco = s.reports.find((r) => r.mac === R16)!;
  assert.equal(cco.role, 'CCO');
  assert.equal(cco.nid, 'DB:D2:29:7F:43:D6:0C');
  assert.equal(cco.stations.length, 4);
  assert.deepEqual(cco.stations.find((x) => x.mac === C4), { mac: C4, tei: 5, bda: 'A8:63:7D:A6:7E:66', tx: 77, rx: 44 });
  for (const r of s.reports) assert.equal(r.ccoMac, R16);
});

test('assesses the real capture: coordinator, silent adapter, weak adapter', () => {
  const n = assess(parseStatus(fixture), config, rules);
  assert.equal(n.coordinatorMac, R16);
  assert.equal(n.coordinatorName, 'COVR .3 / Pi 3');
  assert.equal(n.coordinatorCandidate, 'COVR .3 / Pi 3');
  assert.equal(n.adapterCount, 5);
  assert.equal(n.answeringCount, 4);
  const ae = n.adapters.find((a) => a.mac === AE)!;
  assert.equal(ae.answers, false, '40:AE never answers management messages');
  assert.equal(ae.bridgedMac, 'A8:63:7D:A6:7E:51');
  assert.equal(ae.health, 'OK');
  const c4 = n.adapters.find((a) => a.mac === C4)!;
  assert.equal(c4.sendRate, 47);
  assert.equal(c4.health, 'DEGRADED');
  assert.equal(n.weakestAdapter, 'COVR .4');
  assert.equal(n.health, 'DEGRADED');
});

test('a required adapter nobody reports is FAILED', () => {
  const n = assess(parseStatus(fixture), { ...config, '11:22:33:44:55:66': { name: 'X', required: true } }, rules);
  assert.equal(n.adapters.find((a) => a.name === 'X')!.health, 'FAILED');
  assert.equal(n.health, 'FAILED');
  // Not required and absent: not listed at all.
  assert.equal(n.adapters.some((a) => a.mac === '98:25:4A:C5:98:48'), false);
});

test('dead transmit direction is FAILED unless the probe answers', () => {
  // C sends nothing that anybody receives, but receives 120.
  const s = net([['A', 'B', 200, 200], ['A', 'C', 120, 0], ['B', 'C', 100, 0]]);
  const cMac = '00:00:00:00:00:0C';
  let c = assess(s, { [cMac]: { name: 'C', probe: '10.0.0.3' } }, rules).adapters.find((a) => a.mac === cMac)!;
  assert.equal(c.health, 'FAILED');
  assert.match(c.findings[0], /transmit direction dead/);
  c = assess(s, { [cMac]: { name: 'C', probe: '10.0.0.3' } }, rules, new Map([['10.0.0.3', { loss: 0, rtt: 5 }]])).adapters.find((a) => a.mac === cMac)!;
  assert.equal(c.health, 'UNKNOWN');
  assert.equal(c.probeRtt, 5);
});

test('idle links are not judged, weak ones are', () => {
  const idle = assess(net([['A', 'B', 9, 9], ['A', 'C', 300, 300]]), {}, rules);
  assert.equal(idle.adapters.find((a) => a.mac.endsWith('0B'))!.health, 'UNKNOWN');
  const weak = assess(net([['A', 'B', 30, 200], ['A', 'C', 300, 300]]), {}, rules);
  assert.equal(weak.adapters.find((a) => a.mac.endsWith('0B'))!.health, 'DEGRADED');
});

test('a weakly coupled coordinator is reported with a better candidate', () => {
  const n = assess(net([['A', 'B', 15, 12], ['A', 'C', 9, 9], ['B', 'C', 250, 260]]), { '00:00:00:00:00:0B': { name: 'B' } }, rules);
  assert.equal(n.coordinatorMac, '00:00:00:00:00:0A');
  assert.equal(n.coordinatorCandidate, 'B');
  assert.match(n.findings.join(), /weakly coupled.*B would be a better coordinator/);
  assert.equal(n.health, 'DEGRADED');
});

test('the assessment lands on the EObjects and serialises for DDSR', () => {
  const devices = new PowerlineDevices(models);
  devices.update(assess(parseStatus(fixture), config, rules), '2026-11-10T00:00:00Z');
  assert.equal(devices.devices.size, 6);
  const net = toJson(devices.find('network-dbd2297f43d60c')!.object);
  assert.equal(net.health, 'DEGRADED');
  assert.equal(net.coordinatorName, 'COVR .3 / Pi 3');
  assert.equal((net.links as unknown[]).length, 16);
  const c4 = toJson(devices.find('COVR .4')!.object);
  assert.equal(c4.role, 'STA');
  assert.equal(c4.sendQuality, 'WEAK');
  assert.equal(devices.find('c4:71:54:59:90:f6')?.id, 'adapter-c471545990f6');

  const reg = new DdsrRegistration(join(dir, '../model'), models.powerline, { broker: 'http://x', advertisedHost: 'http://h', provider: 'p', requestor: 'r' });
  const contracts = (reg as any).capabilities().map((c: any) => c.getName()).sort();
  assert.deepEqual(contracts, ['Assessed', 'Coordination', 'Throughput']);
  const xml = (reg as any).serialise([(reg as any).contract((reg as any).capabilities()[0])]) as string;
  assert.match(xml, /powerline\./);
});
