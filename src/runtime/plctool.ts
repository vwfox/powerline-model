/**
 * Parses the output of the bridge's forced SSH command on the router:
 *
 *   @@versions
 *   <plctool -i br-lan -r all>    one line per answering adapter
 *   @@networks
 *   <plctool -i br-lan -m all>    one block per answering adapter
 *
 * Only stdout is parsed; plctool writes its progress lines to stderr.
 */

export interface StationReport {
  mac: string;
  tei: number;
  bda: string;
  /** Rate the reporting adapter sends to this station, Mbit/s. */
  tx: number;
  /** Rate the reporting adapter receives from this station, Mbit/s. */
  rx: number;
}

export interface AdapterReport {
  mac: string;
  nid?: string;
  snid?: number;
  tei?: number;
  role?: 'STA' | 'PCO' | 'CCO';
  ccoMac?: string;
  ccoTei?: number;
  stations: StationReport[];
}

export interface PlcStatus {
  /** Firmware string by adapter MAC, for every adapter that answered VS_SW_VER. */
  firmware: Map<string, string>;
  /** VS_NW_INFO of every adapter that answered. */
  reports: AdapterReport[];
}

const MAC = /([0-9A-F]{2}(?::[0-9A-F]{2}){5})/i;
const ROLES = ['STA', 'PCO', 'CCO'] as const;

export function parseStatus(text: string): PlcStatus {
  const firmware = new Map<string, string>();
  const reports: AdapterReport[] = [];
  let section = '';
  let adapter: AdapterReport | undefined;
  let station: Partial<StationReport> | undefined;

  const closeStation = (): void => {
    if (adapter && station?.mac) {
      adapter.stations.push({ mac: station.mac, tei: station.tei ?? 0, bda: station.bda ?? '', tx: station.tx ?? 0, rx: station.rx ?? 0 });
    }
    station = undefined;
  };

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '@@versions' || line === '@@networks') { section = line; continue; }
    if (section === '@@versions') {
      // "br-lan 98:48:27:27:18:49 QCA7420 MAC-QCA7420-1.3.1.2141-00-20160428-CS"
      const m = line.match(/^\S+\s+([0-9A-F:]{17})\s+(\S+)\s+(.+)$/i);
      if (m && m[1].toUpperCase() !== 'FF:FF:FF:FF:FF:FF') firmware.set(m[1].toUpperCase(), `${m[2]} ${m[3]}`.trim());
      continue;
    }
    if (section !== '@@networks') continue;
    const source = line.match(/^source address = ([0-9A-F:]{17})/i);
    if (source) {
      closeStation();
      adapter = { mac: source[1].toUpperCase(), stations: [] };
      reports.push(adapter);
      continue;
    }
    if (!adapter) continue;
    const kv = line.match(/^(network|station)->(\w+) = (.*)$/);
    if (!kv) continue;
    const [, scope, key, value] = kv;
    if (scope === 'network') {
      if (key === 'NID') adapter.nid = value.toUpperCase();
      else if (key === 'SNID') adapter.snid = Number(value);
      else if (key === 'TEI') adapter.tei = Number(value);
      else if (key === 'ROLE') adapter.role = ROLES[parseInt(value, 16)] ?? 'STA';
      else if (key === 'CCO_DA') adapter.ccoMac = value.match(MAC)?.[1].toUpperCase();
      else if (key === 'CCO_TEI') adapter.ccoTei = Number(value);
      continue;
    }
    if (key === 'MAC') { closeStation(); station = { mac: value.toUpperCase() }; }
    else if (!station) continue;
    else if (key === 'TEI') station.tei = Number(value);
    else if (key === 'BDA') station.bda = value.toUpperCase();
    else if (key === 'AvgPHYDR_TX') station.tx = parseInt(value, 10) || 0;
    else if (key === 'AvgPHYDR_RX') station.rx = parseInt(value, 10) || 0;
  }
  closeStation();
  return { firmware, reports };
}
