/**
 * Journal des écritures OPC UA reçues par le simulateur.
 *
 * But : voir sur le simulateur ce que le superviseur (WinCC OA, datalogger_manager) envoie
 * réellement au datalogger — configuration par voie (Pnn.Config.*), contexte, commandes — y
 * compris les écritures REFUSÉES (nœud inexistant, type incorrect, nœud non inscriptible).
 *
 * Les écritures sont captées au niveau du serveur (événements `request` / `response` de
 * node-opcua) et non sur chaque variable : une écriture vers un nœud absent est rejetée
 * (BadNodeIdUnknown) avant d'atteindre une variable et serait sinon invisible.
 */

import { DataType, NodeId, StatusCode, StatusCodes, Variant } from 'node-opcua';
import type { AddressSpace, BaseNode, OPCUAServer } from 'node-opcua';
import type { ExpectedNodes } from './expected-nodes';

/** Une écriture d'un nœud (un élément de `WriteRequest.nodesToWrite`). */
export interface WriteRecord {
  /** Horodatage de réception (ISO) */
  at: string;
  /** NodeId tel que reçu (après résolution des nœuds enregistrés) */
  nodeId: string;
  /** Chemin lisible (`P03.Config.Processing.WindowSize`), le NodeId si le nœud est inconnu */
  path: string;
  /** Attribut écrit (`Value` dans le cas normal) */
  attribute: string;
  /** Type OPC UA de la valeur écrite */
  dataType: string;
  /** Valeur écrite (sérialisable JSON) */
  value: unknown;
  /** Nom du StatusCode retourné au client (`Good`, `BadNodeIdUnknown`…) */
  status: string;
  /** StatusCode numérique */
  statusCode: number;
  /** Écriture acceptée */
  ok: boolean;
  /** Client à l'origine (application, session, adresse) */
  client: string;
  /** État d'acquisition à la réception de la requête (commandes `Command.*` seulement) */
  stateBefore?: number | null;
  /** État d'acquisition juste après le traitement de la requête (commandes seulement) */
  stateAfter?: number | null;
}

/** Dernière écriture d'un nœud, avec le nombre d'écritures reçues. */
export interface LatestWrite extends WriteRecord {
  count: number;
  /** Valeur actuelle du nœud dans le simulateur (null si nœud inconnu) */
  currentValue?: unknown;
}

/** État d'un nœud connu, vu depuis le dernier Configure. */
export type NodeState =
  /** reçu et accepté, pour le dernier Configure (ou après) */
  | 'ok'
  /** dernière écriture refusée */
  | 'refused'
  /** reçu, mais avant le Configure précédent : non renvoyé pour le dernier Configure */
  | 'stale'
  /** jamais reçu */
  | 'missing';

/** Nœud que le superviseur peut écrire, listé même quand rien n'est arrivé. */
export interface KnownNode {
  path: string;
  label: string;
  /** Facultatif : envoyé seulement dans certains cas ; son absence ne dégrade pas la pastille */
  optional: boolean;
  state: NodeState;
  latest: LatestWrite | null;
}

/** Synthèse d'un périmètre (un paramètre Pnn ou la machine : nœuds Station.* du NodeSet). */
export type ScopeHealth = 'none' | 'ok' | 'warn' | 'error';

export interface ScopeSummary {
  /** Nombre d'écritures reçues */
  count: number;
  /** Nombre d'écritures refusées */
  refused: number;
  /** Dernière réception (ISO) */
  lastAt: string | null;
  health: ScopeHealth;
}

/** Origine de la liste des nœuds : fichier NodeSet (--expected-nodes), sinon liste intégrée. */
export interface NodeListSource {
  file: string;
  rule: 'accessLevel' | 'paths';
}

export interface WriteJournalSummary {
  /** Incrémenté à chaque écriture : l'IHM ne relit le détail que s'il change */
  version: number;
  listSource: NodeListSource | null;
  configureAt: string | null;
  prevConfigureAt: string | null;
  params: Record<number, ScopeSummary>;
  machine: ScopeSummary;
  heartbeat: { count: number; lastAt: string | null; lastValue: unknown };
}

export interface ScopeDetail {
  version: number;
  scope: string;
  listSource: NodeListSource | null;
  configureAt: string | null;
  prevConfigureAt: string | null;
  /** Nœuds connus, dans l'ordre d'affichage, reçus ou non */
  nodes: KnownNode[];
  latest: LatestWrite[];
  history: WriteRecord[];
  summary: ScopeSummary;
}

/**
 * Nœuds de configuration et de contexte qu'un superviseur écrit avant « Configurer ».
 * Facultatif : envoyé seulement dans certains cas (déclenchement sur seuil, nœud absent du firmware V19).
 */
const KNOWN_PARAM: { suffix: string; label: string; optional: boolean }[] = [
  { suffix: 'Config.EngRange.MinimumValue', label: 'Tolérance basse (limit.tolerance_x.low)', optional: false },
  { suffix: 'Config.EngRange.MaximumValue', label: 'Tolérance haute (limit.tolerance_x.high)', optional: false },
  { suffix: 'Config.Processing.Function', label: 'Prétraitement (spc.measurement.type)', optional: false },
  { suffix: 'Config.Processing.WindowSize', label: 'Points de moyennage (spc.measurement.points)', optional: false },
  { suffix: 'Config.SampleRate', label: 'Fréquence d’acquisition (measurement.frequency)', optional: false },
  { suffix: 'Config.RawRange.MinimumValue', label: 'Échelle brute basse (spc.measurement.rawRange.min)', optional: false },
  { suffix: 'Config.RawRange.MaximumValue', label: 'Échelle brute haute (spc.measurement.rawRange.max)', optional: false },
];

const KNOWN_MACHINE: { path: string; label: string; optional: boolean }[] = [
  // Station.* — conditions : écrites seulement si la gamme déclare un déclenchement
  { path: 'Station.Config.StartCondition.Type', label: 'Déclenchement : type (acquisition.start.type)', optional: true },
  { path: 'Station.Config.StartCondition.ParameterIndex', label: 'Déclenchement : paramètre surveillé', optional: true },
  { path: 'Station.Config.StartCondition.Threshold', label: 'Déclenchement : seuil (acquisition.start.threshold)', optional: true },
  { path: 'Station.Config.StartCondition.Hysteresis', label: 'Déclenchement : hystérésis (acquisition.start.hysteresis.level)', optional: true },
  { path: 'Station.Config.StartCondition.TimeDelay', label: 'Déclenchement : délai (acquisition.start.hysteresis.delay)', optional: true },
  { path: 'Station.Config.StopCondition.Type', label: 'Arrêt : type (acquisition.stop.type)', optional: true },
  { path: 'Station.Config.StopCondition.ParameterIndex', label: 'Arrêt : paramètre surveillé', optional: true },
  { path: 'Station.Config.StopCondition.Threshold', label: 'Arrêt : seuil (acquisition.stop.threshold)', optional: true },
  { path: 'Station.Config.StopCondition.Hysteresis', label: 'Arrêt : hystérésis (acquisition.stop.hysteresis.level)', optional: true },
  { path: 'Station.Config.StopCondition.TimeDelay', label: 'Arrêt : délai (acquisition.stop.hysteresis.delay)', optional: true },
  { path: 'Station.ExternalTimeReference', label: 'Référence de temps (périodique)', optional: true },
  // Station.Context.*
  { path: 'Station.Context.ProductionOrderId', label: 'OF', optional: false },
  { path: 'Station.Context.OperationId', label: 'Opération', optional: false },
  { path: 'Station.Context.RoutingId', label: 'Gamme', optional: false },
  { path: 'Station.Context.SpecString1', label: 'Procédé', optional: false },
  { path: 'Station.Context.SpecDouble1', label: 'Diamètre de virole', optional: false },
  { path: 'Station.Context.SpecString2', label: 'Mélange de gaz', optional: true },
];

/** Libellés d'affichage par chemin relatif (sans effet sur la liste). */
const LABELS: Record<string, string> = Object.fromEntries([
  ...KNOWN_PARAM.map((n) => [n.suffix, n.label]),
  ...KNOWN_MACHINE.map((n) => [n.path, n.label]),
]);

const PARAM_HISTORY = 100;
const MACHINE_HISTORY = 200;
const PENDING_TTL_MS = 30000;
const OBJECTS_FOLDER = 'ns=0;i=85';

const ATTRIBUTE_NAMES: Record<number, string> = {
  1: 'NodeId', 2: 'NodeClass', 3: 'BrowseName', 4: 'DisplayName', 5: 'Description',
  13: 'Value', 14: 'DataType', 15: 'ValueRank', 17: 'AccessLevel', 18: 'UserAccessLevel',
  19: 'MinimumSamplingInterval', 20: 'Historizing',
};

/** Numéro de voie d'un chemin (`P03.Config…` → 3), comme `pnnOf` côté WinCC OA ; 0 sinon. */
export function paramIndexOf(path: string): number {
  const m = /(?:^|\.)P(\d+)(?:\.|$)/.exec(path);
  return m ? Number(m[1]) : 0;
}

/** Valeur OPC UA → valeur sérialisable JSON. */
function toJson(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`;
  if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>).map(toJson);
  if (Array.isArray(v)) return v.map(toJson);
  if (typeof v === 'object') {
    const o = v as { toString?: () => string; constructor?: { name?: string } };
    // LocalizedText, QualifiedName, NodeId… : leur forme texte suffit
    if (o.constructor && o.constructor.name !== 'Object' && typeof o.toString === 'function') return o.toString();
    return v;
  }
  return v;
}

function statusName(code: StatusCode | number | undefined): { name: string; value: number } {
  if (code === undefined || code === null) return { name: 'Unknown', value: 0xffffffff };
  if (typeof code === 'number') {
    const found = Object.values(StatusCodes).find((s) => (s as StatusCode).value === code) as StatusCode | undefined;
    return { name: found ? found.name : `0x${code.toString(16).toUpperCase()}`, value: code };
  }
  return { name: code.name, value: code.value };
}

interface Pending {
  at: Date;
  request: { nodesToWrite?: Array<{ nodeId: NodeId; attributeId: number; value?: { value?: Variant } }> };
  client: string;
  stateBefore: number | null;
}

interface ScopeData {
  latest: Map<string, LatestWrite>;
  history: WriteRecord[];
  count: number;
  refused: number;
  lastAt: string | null;
}

function newScope(): ScopeData {
  return { latest: new Map(), history: [], count: 0, refused: 0, lastAt: null };
}

export class WriteJournal {
  private pending = new Map<string, Pending>();
  private pathCache = new Map<string, string>();
  private params = new Map<number, ScopeData>();
  private machine = newScope();
  private heartbeat = { count: 0, lastAt: null as string | null, lastValue: null as unknown };
  private configureAt: string | null = null;
  private prevConfigureAt: string | null = null;
  private version = 0;
  private addressSpace: AddressSpace | null = null;
  private stateReader: (() => number | null) | null = null;
  /** Liste lue dans un NodeSet : remplace la liste intégrée, tous les nœuds y sont neutres */
  private expected: ExpectedNodes | null = null;

  setExpectedNodes(expected: ExpectedNodes): void {
    this.expected = expected;
    this.version++;
  }

  private listSource(): NodeListSource | null {
    return this.expected ? { file: this.expected.source, rule: this.expected.rule } : null;
  }

  /** Lecteur de l'état d'acquisition, pour dater l'effet des commandes reçues (absent en mode NodeSet). */
  setStateReader(reader: () => number | null): void {
    this.stateReader = reader;
  }

  private readState(): number | null {
    try {
      return this.stateReader ? this.stateReader() : null;
    } catch {
      return null;
    }
  }

  /** Branche le journal sur le serveur (après `initialize()` : l'espace d'adresses doit exister). */
  attach(server: OPCUAServer): void {
    this.addressSpace = server.engine.addressSpace;
    const emitter = server as unknown as NodeJS.EventEmitter;

    emitter.on('request', (request: any, channel: any) => {
      if (request?.schema?.name !== 'WriteRequest') return;
      const handle = request.requestHeader?.requestHandle;
      this.pending.set(`${channel?.channelId}:${handle}`, {
        at: new Date(),
        request,
        client: this.describeClient(server, request, channel),
        stateBefore: this.readState(),
      });
      this.prunePending();
    });

    emitter.on('response', (response: any, channel: any) => {
      const name = response?.schema?.name;
      if (name !== 'WriteResponse' && name !== 'ServiceFault') return;
      const key = `${channel?.channelId}:${response.responseHeader?.requestHandle}`;
      const p = this.pending.get(key);
      if (!p) return;
      this.pending.delete(key);
      try {
        this.record(p, name === 'WriteResponse' ? response.results : null, response.responseHeader?.serviceResult);
      } catch (err) {
        console.error('[WriteJournal] enregistrement impossible :', err);
      }
    });
  }

  /** Vide le journal (dernières valeurs, historique, instantanés de Configure). */
  clear(): void {
    this.params.clear();
    this.machine = newScope();
    this.heartbeat = { count: 0, lastAt: null, lastValue: null };
    this.configureAt = null;
    this.prevConfigureAt = null;
    this.version++;
  }

  getSummary(): WriteJournalSummary {
    const params: Record<number, ScopeSummary> = {};
    for (const [index, data] of this.params) {
      params[index] = this.scopeSummary(data, this.nodesForParam(index, data));
    }
    return {
      version: this.version,
      listSource: this.listSource(),
      configureAt: this.configureAt,
      prevConfigureAt: this.prevConfigureAt,
      params,
      machine: this.scopeSummary(this.machine, this.nodesForMachine()),
      heartbeat: { ...this.heartbeat },
    };
  }

  /** Détail d'un paramètre (index ≥ 1) ou de la machine (index 0 : nœuds Station.* du NodeSet). */
  getDetail(index: number): ScopeDetail {
    const data = index > 0 ? this.params.get(index) ?? newScope() : this.machine;
    const nodes = index > 0 ? this.nodesForParam(index, data) : this.nodesForMachine();
    const latest = Array.from(data.latest.values())
      .map((l) => ({ ...l, currentValue: this.readCurrent(l.nodeId) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    return {
      version: this.version,
      scope: index > 0 ? `P${String(index).padStart(2, '0')}` : 'Machine',
      listSource: this.listSource(),
      configureAt: this.configureAt,
      prevConfigureAt: this.prevConfigureAt,
      nodes: nodes.map((n) => (n.latest ? { ...n, latest: { ...n.latest, currentValue: this.readCurrent(n.latest.nodeId) } } : n)),
      latest,
      history: [...data.history].reverse(),
      summary: this.scopeSummary(data, nodes),
    };
  }

  // ---------------------------------------------------------------- enregistrement

  private record(p: Pending, results: Array<StatusCode | number> | null, serviceResult: StatusCode | undefined): void {
    const nodes = p.request.nodesToWrite || [];
    const at = p.at.toISOString();
    // Les commandes sont traitées pendant l'écriture : à la réponse, la transition a eu lieu
    const stateAfter = this.readState();
    nodes.forEach((n, i) => {
      // nodeId lu à la réponse : node-opcua a alors résolu les nœuds enregistrés (RegisterNodes)
      const nodeId = n.nodeId ? n.nodeId.toString() : '?';
      const variant = n.value?.value;
      const st = statusName(results ? results[i] : serviceResult);
      const rec: WriteRecord = {
        at,
        nodeId,
        path: this.pathOf(n.nodeId),
        attribute: ATTRIBUTE_NAMES[n.attributeId] ?? `Attribute ${n.attributeId}`,
        dataType: variant ? DataType[variant.dataType] ?? String(variant.dataType) : '?',
        value: variant ? toJson(variant.value) : null,
        status: st.name,
        statusCode: st.value,
        ok: st.value === StatusCodes.Good.value || (st.value & 0xc0000000) === 0,
        client: p.client,
      };
      if (/(?:^|\.)Command\.\w+$/.test(rec.path)) {
        rec.stateBefore = p.stateBefore;
        rec.stateAfter = stateAfter;
      }
      this.store(rec);
    });
    this.version++;
  }

  private store(rec: WriteRecord): void {
    // Signe de vie : une écriture par seconde, compté à part pour ne pas noyer le reste
    if (/(?:^|\.)Heartbeat$/.test(rec.path) && rec.ok) {
      this.heartbeat.count++;
      this.heartbeat.lastAt = rec.at;
      this.heartbeat.lastValue = rec.value;
      return;
    }

    // Référence de temps : écrite toutes les 10 s, gardée en dernière valeur sans encombrer
    // l'historique (où elle chasserait les commandes et les écritures du Configure)
    if (/(?:^|.)ExternalTimeReference$/.test(rec.path) && rec.ok) {
      const prev = this.machine.latest.get(rec.path);
      this.machine.latest.set(rec.path, { ...rec, count: (prev?.count ?? 0) + 1 });
      return;
    }

    const index = paramIndexOf(rec.path);
    let scope: ScopeData;
    let max: number;
    if (index > 0) {
      scope = this.params.get(index) ?? newScope();
      this.params.set(index, scope);
      max = PARAM_HISTORY;
    } else {
      scope = this.machine;
      max = MACHINE_HISTORY;
    }

    scope.count++;
    if (!rec.ok) scope.refused++;
    scope.lastAt = rec.at;
    scope.history.push(rec);
    if (scope.history.length > max) scope.history.shift();
    const prev = scope.latest.get(rec.path);
    scope.latest.set(rec.path, { ...rec, count: (prev?.count ?? 0) + 1 });

    // Front montant accepté de Command.Configure : début d'une nouvelle configuration
    if (rec.ok && /(?:^|\.)Command\.Configure$/.test(rec.path) && rec.value === true) {
      this.prevConfigureAt = this.configureAt;
      this.configureAt = rec.at;
    }
  }

  // ---------------------------------------------------------------- nœuds connus

  private nodesForParam(index: number, data: ScopeData): KnownNode[] {
    const prefix = this.paramPrefix(index, data);
    if (this.expected) {
      return this.expected.paramSuffixes.map((s) => this.known(`${prefix}${s}`, LABELS[s] ?? '', true, data));
    }
    return KNOWN_PARAM.map((n) => this.known(`${prefix}${n.suffix}`, n.label, n.optional, data));
  }

  private nodesForMachine(): KnownNode[] {
    if (this.expected) {
      return this.expected.stationPaths.map((p) => this.known(p, LABELS[p] ?? '', true, this.machine));
    }
    return KNOWN_MACHINE.map((n) => this.known(n.path, n.label, n.optional, this.machine));
  }

  /** Préfixe des chemins d'un paramètre : celui des écritures reçues, sinon `Pnn.`. */
  private paramPrefix(index: number, data: ScopeData): string {
    for (const path of data.latest.keys()) {
      const m = new RegExp(`^(.*?(?:^|\\.)P0*${index}\\.)`).exec(path);
      if (m) return m[1];
    }
    return `P${String(index).padStart(2, '0')}.`;
  }

  private known(path: string, label: string, optional: boolean, data: ScopeData): KnownNode {
    const latest = data.latest.get(path) ?? null;
    let state: NodeState;
    if (!latest) state = 'missing';
    else if (!latest.ok) state = 'refused';
    // Écrit avant le Configure précédent : rien n'a été renvoyé pour le dernier
    else if (this.prevConfigureAt && latest.at <= this.prevConfigureAt) state = 'stale';
    else state = 'ok';
    return { path, label, optional, state, latest };
  }

  private scopeSummary(data: ScopeData, nodes: KnownNode[]): ScopeSummary {
    let health: ScopeHealth;
    if (data.count === 0) health = 'none';
    else if (Array.from(data.latest.values()).some((l) => !l.ok)) health = 'error';
    // Liste du NodeSet : le fichier dit ce que l'équipement accepte, pas ce que le superviseur doit
    // envoyer ; seul un nœud écrit puis non renvoyé au dernier Configure est une anomalie
    else if (this.expected ? nodes.some((n) => n.state === 'stale') : nodes.some((n) => !n.optional && n.state !== 'ok')) health = 'warn';
    else health = 'ok';
    return { count: data.count, refused: data.refused, lastAt: data.lastAt, health };
  }

  // ---------------------------------------------------------------- utilitaires

  /** Chemin lisible d'un nœud : noms de navigation depuis le dossier Objects. */
  private pathOf(nodeId: NodeId | undefined): string {
    if (!nodeId) return '?';
    const key = nodeId.toString();
    const cached = this.pathCache.get(key);
    if (cached) return cached;

    let path = '';
    const node = this.addressSpace?.findNode(nodeId);
    if (node) {
      const names: string[] = [];
      let cur: BaseNode | null = node;
      for (let guard = 0; cur && guard < 20; guard++) {
        if (cur.nodeId.toString() === OBJECTS_FOLDER) break;
        names.unshift(cur.browseName.name ?? '?');
        cur = (cur as any).parent ?? null;
      }
      path = names.join('.');
    }
    if (!path) {
      // Nœud inconnu : l'identifiant chaîne porte le chemin (`ns=2;s=Station.X`), sinon le NodeId
      path = typeof nodeId.value === 'string' ? nodeId.value : key;
    }
    // On ne met pas en cache un nœud inconnu : il peut apparaître plus tard
    if (node) this.pathCache.set(key, path);
    return path;
  }

  private readCurrent(nodeId: string): unknown {
    try {
      const node = this.addressSpace?.findNode(nodeId) as any;
      if (!node || typeof node.readValue !== 'function') return null;
      return toJson(node.readValue().value?.value);
    } catch {
      return null;
    }
  }

  private describeClient(server: OPCUAServer, request: any, channel: any): string {
    const parts: string[] = [];
    try {
      const token = request.requestHeader?.authenticationToken;
      const session = token ? (server.engine as any).getSession?.(token) : null;
      const app = session?.clientDescription?.applicationName?.text;
      if (app) parts.push(app);
      if (session?.sessionName) parts.push(`session ${session.sessionName}`);
    } catch {
      // pas de session : on garde l'adresse
    }
    const addr = channel?.remoteAddress;
    if (addr) parts.push(`${String(addr).replace(/^::ffff:/, '')}${channel.remotePort ? `:${channel.remotePort}` : ''}`);
    return parts.join(' · ') || 'inconnu';
  }

  private prunePending(): void {
    const limit = Date.now() - PENDING_TTL_MS;
    for (const [k, p] of this.pending) if (p.at.getTime() < limit) this.pending.delete(k);
  }
}
