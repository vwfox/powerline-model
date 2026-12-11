/**
 * Loads powerline.ecore and keeps one dynamic EObject per network and adapter.
 * The assessment (assess.ts) is copied onto the objects by feature name, so
 * the model decides what is exposed: a value without a matching attribute is
 * simply not stored.
 */
import { EResourceSetImpl, URI, type EClass, type EObject, type EPackage } from '@emfts/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdapterState, NetworkState, Rules } from './assess.ts';

export interface PowerlineDevice {
  /** network-<nid> or adapter-<mac>, without colons, lower case. */
  id: string;
  kind: 'network' | 'adapter';
  object: EObject;
}

export interface Models {
  powerline: EPackage;
  rules: Rules;
  classByKind: Map<string, EClass>;
}

export function annotation(element: any, source: string): Map<string, string> | undefined {
  const details = element.getEAnnotation?.(source)?.getDetails();
  if (!details) return undefined;
  return new Map((details.keys() as string[]).map((k) => [k, details.getByKey(k) as string]));
}

export function loadModels(modelDir: string): Models {
  const resourceSet = new EResourceSetImpl();
  const resource = resourceSet.createResource(URI.createURI('powerline.ecore'));
  (resource as any).loadFromString(readFileSync(join(modelDir, 'powerline.ecore'), 'utf8'));
  const powerline = resource.getContents().get(0) as EPackage;
  const r = annotation(powerline, 'powerline.rules');
  const rules: Rules = { goodRate: Number(r?.get('goodRate') ?? 50), idleRate: Number(r?.get('idleRate') ?? 9) };
  const classByKind = new Map<string, EClass>();
  for (const c of powerline.getEClassifiers().toArray() as any[]) {
    const kind = annotation(c, 'powerline.device')?.get('kind');
    if (kind) classByKind.set(kind, c);
  }
  return { powerline, rules, classByKind };
}

const compact = (s: string): string => s.replaceAll(':', '').toLowerCase();

/** Sets every attribute of the object whose name matches a key of values; missing values unset it. */
function apply(object: EObject, values: Record<string, unknown>): void {
  const eClass = object.eClass() as EClass;
  for (const attribute of eClass.getEAllAttributes().toArray() as any[]) {
    const name = attribute.getName() as string;
    if (name === 'deviceId') continue;
    if (!(name in values)) continue;
    const value = values[name];
    if (value === undefined || value === null) { object.eUnset(attribute); continue; }
    const type = attribute.getEType();
    if (attribute.isMany()) {
      const list = object.eGet(attribute) as any;
      list.clear();
      for (const v of value as unknown[]) list.add(v);
    } else if (type?.eClass().getName() === 'EEnum') {
      const literal = type.getEEnumLiteral(value as string);
      object.eSet(attribute, literal?.getInstance?.() ?? literal);
    } else object.eSet(attribute, value);
  }
}

/** The devices of one network, updated in place after every poll. */
export class PowerlineDevices {
  readonly devices = new Map<string, PowerlineDevice>();
  private readonly models: Models;
  onDevice?: (device: PowerlineDevice) => void;

  constructor(models: Models) { this.models = models; }

  private device(kind: 'network' | 'adapter', key: string): PowerlineDevice {
    const id = `${kind}-${compact(key)}`;
    let device = this.devices.get(id);
    if (!device) {
      const eClass = this.models.classByKind.get(kind)!;
      const object = this.models.powerline.getEFactoryInstance().create(eClass);
      object.eSet(eClass.getEStructuralFeature('deviceId')!, id);
      device = { id, kind, object };
      this.devices.set(id, device);
      this.onDevice?.(device);
    }
    return device;
  }

  update(state: NetworkState, time: string): void {
    if (state.nid) {
      const network = this.device('network', state.nid);
      const { links, adapters, ...values } = state;
      apply(network.object, { ...values, name: 'Powerline network', lastUpdate: time });
      const eClass = network.object.eClass() as EClass;
      const linkClass = this.models.powerline.getEClassifier('Link') as EClass;
      const list = network.object.eGet(eClass.getEStructuralFeature('links')!) as any;
      list.clear();
      for (const l of links) {
        const link = this.models.powerline.getEFactoryInstance().create(linkClass);
        apply(link, { from: l.from, to: l.to, txRate: l.tx, rxRate: l.rx });
        list.add(link);
      }
    }
    for (const a of state.adapters) this.updateAdapter(a, time);
  }

  private updateAdapter(a: AdapterState, time: string): void {
    const { present, ...values } = a;
    apply(this.device('adapter', a.mac).object, { ...values, lastUpdate: time });
  }

  find(name: string): PowerlineDevice | undefined {
    const key = name.toLowerCase();
    return this.devices.get(key) ?? [...this.devices.values()].find((d) =>
      d.id.endsWith(compact(key)) || displayName(d).toLowerCase() === key);
  }
}

export function displayName(device: PowerlineDevice): string {
  const f = device.object.eClass().getEStructuralFeature('name');
  return (f && device.object.eIsSet(f) ? String(device.object.eGet(f)) : '') || device.id;
}

/** Plain JSON view of an object: set attributes plus contained objects. */
export function toJson(object: EObject): Record<string, unknown> {
  const eClass = object.eClass() as EClass;
  const out: Record<string, unknown> = {};
  for (const f of eClass.getEAllStructuralFeatures().toArray() as any[]) {
    if (!object.eIsSet(f)) continue;
    const value = object.eGet(f) as any;
    const isEnum = f.getEType()?.eClass().getName() === 'EEnum';
    const plain = (v: any): unknown => (isEnum ? (typeof v?.getName === 'function' ? v.getName() : v?.name ?? v)
      : v && typeof v === 'object' && typeof v.eClass === 'function' ? toJson(v) : v);
    out[f.getName()] = f.isMany() ? (value.toArray() as any[]).map(plain) : plain(value);
  }
  return out;
}
