/**
 * Turns one poll (parsed plctool output plus probe results) into the
 * assessment of the network and of every adapter. Pure function; the
 * thresholds come from the 'powerline.rules' annotation of the model.
 */
import type { PlcStatus } from './plctool.ts';

export type Health = 'UNKNOWN' | 'OK' | 'DEGRADED' | 'FAILED';
export type Quality = 'NONE' | 'IDLE' | 'WEAK' | 'GOOD';
export type Role = 'STA' | 'PCO' | 'CCO';

export interface Rules { goodRate: number; idleRate: number }

export interface AdapterConfig { name?: string; probe?: string; required?: boolean }

export interface ProbeResult { loss: number; rtt?: number }

export interface LinkRate { from: string; to: string; tx: number; rx: number }

export interface AdapterState {
  mac: string;
  name: string;
  tei?: number;
  role?: Role;
  bridgedMac?: string;
  firmware?: string;
  answers: boolean;
  present: boolean;
  sendRate: number;
  receiveRate: number;
  sendQuality: Quality;
  receiveQuality: Quality;
  probeLoss?: number;
  probeRtt?: number;
  health: Health;
  findings: string[];
}

export interface NetworkState {
  nid?: string;
  snid?: number;
  coordinatorMac?: string;
  coordinatorName?: string;
  coordinatorTei?: number;
  coordinatorBestRate?: number;
  coordinatorCandidate?: string;
  adapterCount: number;
  answeringCount: number;
  goodCount: number;
  weakestAdapter?: string;
  health: Health;
  findings: string[];
  links: LinkRate[];
  adapters: AdapterState[];
}

const SEVERITY: Record<Health, number> = { UNKNOWN: 0, OK: 1, DEGRADED: 2, FAILED: 3 };
const worst = (a: Health, b: Health): Health => (SEVERITY[b] > SEVERITY[a] ? b : a);

export function quality(rate: number, rules: Rules): Quality {
  if (rate <= 0) return 'NONE';
  if (rate <= rules.idleRate) return 'IDLE';
  return rate < rules.goodRate ? 'WEAK' : 'GOOD';
}

export function assess(status: PlcStatus, config: Record<string, AdapterConfig>, rules: Rules,
  probes: Map<string, ProbeResult> = new Map()): NetworkState {
  const name = (mac: string): string => config[mac]?.name ?? mac;
  const links: LinkRate[] = status.reports.flatMap((r) => r.stations.map((s) => ({ from: r.mac, to: s.mac, tx: s.tx, rx: s.rx })));

  // Every adapter that answered or that another adapter reports.
  const macs = new Set<string>([...status.reports.map((r) => r.mac), ...links.map((l) => l.to)]);
  const ownReport = new Map(status.reports.map((r) => [r.mac, r]));
  const peerView = new Map<string, { tei: number; bda: string }>();
  for (const r of status.reports) for (const s of r.stations) peerView.set(s.mac, { tei: s.tei, bda: s.bda });

  // Coordinator: majority vote of the answering adapters (they normally agree).
  const votes = new Map<string, number>();
  for (const r of status.reports) {
    const cco = r.role === 'CCO' ? r.mac : r.ccoMac;
    if (cco) votes.set(cco, (votes.get(cco) ?? 0) + 1);
  }
  const coordinatorMac = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];

  /** Best rate in each direction of an adapter, seen from both ends of every link. */
  const rates = (mac: string): { send: number; receive: number; pairs: Map<string, number> } => {
    let send = 0;
    let receive = 0;
    const pairs = new Map<string, number>(); // peer -> weaker direction of the pair
    const add = (peer: string, out: number, inn: number): void => {
      send = Math.max(send, out);
      receive = Math.max(receive, inn);
      pairs.set(peer, Math.max(pairs.get(peer) ?? 0, Math.min(out, inn)));
    };
    for (const l of links) {
      if (l.to === mac) add(l.from, l.rx, l.tx); // the peer receives what this adapter sends
      if (l.from === mac) add(l.to, l.tx, l.rx);
    }
    return { send, receive, pairs };
  };

  const adapters: AdapterState[] = [];
  const allMacs = new Set([...macs, ...Object.keys(config).filter((m) => config[m].required)]);
  for (const mac of [...allMacs].sort()) {
    const present = macs.has(mac);
    const own = ownReport.get(mac);
    const { send, receive } = rates(mac);
    const probe = config[mac]?.probe ? probes.get(config[mac].probe!) : undefined;
    const a: AdapterState = {
      mac, name: name(mac), present,
      tei: own?.tei ?? peerView.get(mac)?.tei,
      role: mac === coordinatorMac ? 'CCO' : (own?.role ?? (present ? 'STA' : undefined)),
      bridgedMac: peerView.get(mac)?.bda || undefined,
      firmware: status.firmware.get(mac),
      answers: !!own,
      sendRate: send, receiveRate: receive,
      sendQuality: quality(send, rules), receiveQuality: quality(receive, rules),
      probeLoss: probe?.loss, probeRtt: probe?.rtt,
      health: 'UNKNOWN', findings: [],
    };
    const finding = (h: Health, text: string): void => { a.health = worst(a.health, h); a.findings.push(text); };

    // A dead direction is only believed when the probe does not prove the opposite.
    const probeAnswers = probe !== undefined && probe.loss < 100;
    const dead = (direction: string, hint: string): void => {
      if (probeAnswers) finding('UNKNOWN', `peers report no ${direction} rate, but the load probe answers - rate report not trustworthy`);
      else finding('FAILED', `${direction} direction dead: ${hint} - power-cycle the adapter`);
    };
    if (!present) {
      finding('FAILED', 'not in the network: no adapter reports it');
    } else if (send === 0 && receive > rules.idleRate) {
      dead('transmit', `peers send at up to ${receive} Mbit/s but never received a frame from it`);
    } else if (receive === 0 && send > rules.idleRate) {
      dead('receive', `it sends at up to ${send} Mbit/s but no peer ever reached it`);
    } else {
      // Each direction on its own; an idle direction (ROBO fallback) is not judged.
      const judged = [a.sendQuality, a.receiveQuality].filter((q) => q === 'WEAK' || q === 'GOOD');
      if (judged.length === 0) finding('UNKNOWN', 'no recent traffic on any of its links (ROBO fallback), rates cannot be judged');
      else if (judged.includes('WEAK')) finding('DEGRADED', `low throughput: best rates ${send} Mbit/s out, ${receive} Mbit/s in (good from ${rules.goodRate})`);
      else a.health = 'OK';
    }
    if (probe) {
      if (probe.loss >= 100) finding('FAILED', `load probe to ${config[mac].probe} got no answer`);
      else if (probe.loss >= 5) finding('DEGRADED', `load probe to ${config[mac].probe} lost ${probe.loss} % of the packets`);
    }
    adapters.push(a);
  }

  // Network level.
  const present = adapters.filter((a) => a.present);
  const coordinator = adapters.find((a) => a.mac === coordinatorMac);
  const pairScore = (mac: string): number => [...rates(mac).pairs.values()].reduce((s, r) => s + r, 0);
  const candidate = present.map((a) => ({ a, score: pairScore(a.mac) })).sort((x, y) => y.score - x.score)[0]?.a;
  const coordinatorBestRate = coordinatorMac ? Math.max(0, ...rates(coordinatorMac).pairs.values()) : undefined;
  const weakest = present.filter((a) => a.health !== 'UNKNOWN')
    .sort((x, y) => Math.min(x.sendRate, x.receiveRate) - Math.min(y.sendRate, y.receiveRate))[0];

  const network: NetworkState = {
    nid: status.reports.find((r) => r.nid)?.nid,
    snid: status.reports.find((r) => r.snid !== undefined)?.snid,
    coordinatorMac, coordinatorName: coordinatorMac ? name(coordinatorMac) : undefined,
    coordinatorTei: coordinator?.tei, coordinatorBestRate,
    coordinatorCandidate: candidate?.name,
    adapterCount: present.length,
    answeringCount: status.reports.length,
    goodCount: adapters.filter((a) => a.health === 'OK').length,
    weakestAdapter: weakest?.name,
    health: 'OK', findings: [], links, adapters,
  };
  const finding = (h: Health, text: string): void => { network.health = worst(network.health, h); network.findings.push(text); };

  if (status.reports.length === 0) {
    network.health = 'FAILED';
    network.findings.push('no adapter answered the management messages');
    return network;
  }
  if (votes.size > 1) finding('DEGRADED', `adapters disagree about the coordinator: ${[...votes.keys()].map(name).join(', ')}`);
  if (coordinatorBestRate !== undefined && quality(coordinatorBestRate, rules) !== 'GOOD') {
    finding('DEGRADED', `coordinator ${network.coordinatorName} is weakly coupled (best link ${coordinatorBestRate} Mbit/s)`
      + (candidate && candidate.mac !== coordinatorMac ? `; ${candidate.name} would be a better coordinator - power-cycle the current one` : ''));
  }
  for (const a of adapters) {
    if (a.health === 'FAILED' || a.health === 'DEGRADED') finding(a.health, `${a.name}: ${a.findings[0]}`);
  }
  return network;
}
