/**
 * Liste des nœuds affichés dans les popups « DL », lue dans un fichier NodeSet (option --expected-nodes).
 *
 * On reconstruit l'arbre des instances depuis le dossier Objects (i=85) et on garde les variables
 * inscriptibles :
 *  - de l'instance d'un paramètre (type CCParameterType) : chemins relatifs, appliqués à chaque voie
 *    du simulateur (`Config.Processing.WindowSize` → `P03.Config.Processing.WindowSize`) ;
 *  - de l'instance de la station (type CCStationType, à défaut l'objet `Station`), hors commandes et
 *    signe de vie, affichés à part.
 *
 * « Inscriptible » : bit CurrentWrite (2) de l'AccessLevel. Quand cet attribut est inexploitable — valeur
 * hors d'un octet ou aucune variable inscriptible (export SiOME du NodeSet thermie : 2048 partout) — on
 * applique une règle de chemins : `Config.*` pour un paramètre ; `Config.*`, `Context.*` (hors `*Info*`,
 * renseignés par l'équipement) et `ExternalTimeReference` pour la station.
 */

import fs from 'fs';
import path from 'path';

export interface ExpectedNodes {
  /** Nom du fichier lu */
  source: string;
  /** Règle appliquée : attribut AccessLevel, ou chemins (AccessLevel uniforme) */
  rule: 'accessLevel' | 'paths';
  /** Chemins relatifs à une voie (`Config.EngRange.MinimumValue`…) */
  paramSuffixes: string[];
  /** Chemins de la station, préfixés `Station.` */
  stationPaths: string[];
  /** Nombre d'instances de paramètre trouvées dans le fichier */
  paramInstances: number;
}

interface XmlNode {
  id: string;
  kind: string;
  browseName: string;
  accessLevel: string | null;
  refs: { type: string; forward: boolean; target: string }[];
}

const OBJECTS_FOLDER = 'i=85';
const HIERARCHICAL = new Set(['HasComponent', 'HasProperty', 'Organizes', 'i=47', 'i=46', 'i=35']);
const TYPE_DEFINITION = new Set(['HasTypeDefinition', 'i=40']);
/** Station : écrits par le superviseur mais présentés à part (commandes, signe de vie) */
const STATION_EXCLUDED = /^(Command\.|Heartbeat$|HeartbeatAck$)/;

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? m[1] : null;
}

/** BrowseName sans l'index d'espace de noms (`1:Config` → `Config`). */
function bare(browseName: string): string {
  return browseName.replace(/^\d+:/, '');
}

function parseNodes(xml: string): Map<string, XmlNode> {
  const nodes = new Map<string, XmlNode>();
  const re = /<(UAObject|UAVariable|UAObjectType|UAVariableType|UAMethod)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const [, kind, attrs, , body = ''] = m;
    const id = attr(attrs, 'NodeId');
    if (!id) continue;
    const refs: XmlNode['refs'] = [];
    const rr = /<Reference\b([^>]*)>([^<]+)<\/Reference>/g;
    let r: RegExpExecArray | null;
    while ((r = rr.exec(body))) {
      const type = attr(r[1], 'ReferenceType');
      if (type) refs.push({ type, forward: attr(r[1], 'IsForward') !== 'false', target: r[2].trim() });
    }
    nodes.set(id, { id, kind, browseName: bare(attr(attrs, 'BrowseName') ?? ''), accessLevel: attr(attrs, 'AccessLevel'), refs });
  }
  return nodes;
}

export function loadExpectedNodes(file: string): ExpectedNodes {
  const xml = fs.readFileSync(file, 'utf8');
  const nodes = parseNodes(xml);
  if (nodes.size === 0) throw new Error(`aucun nœud UANodeSet dans ${file}`);

  // Enfants hiérarchiques (références directes et inverses) et type de chaque instance
  const children = new Map<string, Set<string>>();
  const typeOf = new Map<string, string>();
  const addChild = (parent: string, child: string) => {
    if (!children.has(parent)) children.set(parent, new Set());
    children.get(parent)!.add(child);
  };
  for (const n of nodes.values()) {
    for (const r of n.refs) {
      if (HIERARCHICAL.has(r.type)) {
        if (r.forward) addChild(n.id, r.target);
        else addChild(r.target, n.id);
      } else if (TYPE_DEFINITION.has(r.type) && r.forward) {
        typeOf.set(n.id, nodes.get(r.target)?.browseName ?? r.target);
      }
    }
  }

  /** Variables sous un nœud : chemin relatif → AccessLevel. */
  const variablesUnder = (rootId: string): Map<string, string | null> => {
    const out = new Map<string, string | null>();
    const walk = (id: string, prefix: string, depth: number) => {
      if (depth > 10) return;
      for (const c of children.get(id) ?? []) {
        const n = nodes.get(c);
        if (!n || (n.kind !== 'UAObject' && n.kind !== 'UAVariable')) continue;
        const p = prefix ? `${prefix}.${n.browseName}` : n.browseName;
        if (n.kind === 'UAVariable') out.set(p, n.accessLevel);
        walk(c, p, depth + 1);
      }
    };
    walk(rootId, '', 0);
    return out;
  };

  const topObjects = [...(children.get(OBJECTS_FOLDER) ?? [])]
    .map((id) => nodes.get(id))
    .filter((n): n is XmlNode => !!n && n.kind === 'UAObject');
  const params = topObjects.filter((n) => /CCParameterType$/.test(typeOf.get(n.id) ?? ''));
  const station = topObjects.find((n) => /CCStationType$/.test(typeOf.get(n.id) ?? ''))
    ?? topObjects.find((n) => n.browseName === 'Station');
  if (params.length === 0 && !station) {
    throw new Error(`${file} : ni instance de CCParameterType ni station sous Objects`);
  }

  const paramVars = params.map((p) => variablesUnder(p.id));
  const stationVars = station ? variablesUnder(station.id) : new Map<string, string | null>();

  // AccessLevel inexploitable (valeur hors d'un octet, ou aucune variable inscriptible) : règle de chemins
  const writable = (al: string | null) => (Number(al ?? 1) & 2) !== 0;
  const levels: (string | null)[] = [];
  for (const vars of [...paramVars, stationVars]) levels.push(...vars.values());
  const usable = levels.every((al) => al === null || Number(al) <= 255) && levels.some(writable);
  const rule: ExpectedNodes['rule'] = usable ? 'accessLevel' : 'paths';

  const suffixes = new Set<string>();
  for (const vars of paramVars) {
    for (const [p, al] of vars) {
      if (rule === 'accessLevel' ? writable(al) : /^Config\./.test(p)) suffixes.add(p);
    }
  }
  const stationPaths: string[] = [];
  for (const [p, al] of stationVars) {
    if (STATION_EXCLUDED.test(p)) continue;
    const keep = rule === 'accessLevel'
      ? writable(al)
      : /^Config\./.test(p) || (/^Context\./.test(p) && !/Info\d*$/.test(p)) || p === 'ExternalTimeReference';
    if (keep) stationPaths.push(`Station.${p}`);
  }

  return {
    source: path.basename(file),
    rule,
    paramSuffixes: [...suffixes].sort(),
    stationPaths: stationPaths.sort(),
    paramInstances: params.length,
  };
}
