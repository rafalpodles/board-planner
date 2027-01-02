import { asOnDisk } from "./disk-name.js";

export interface TreeLink {
  path: string;
  target: string;
}

/** A commit's tree: every path in it, and the symlinks among them with their targets. */
export interface LinkTree {
  paths: string[];
  links: TreeLink[];
}

export type LinkFault = "leaves" | "unresolvable";
export type FaultyLink = TreeLink & { fault: LinkFault };
/** A link with the path it leads to, as the disk compares names; the root is "". */
export type PlacedLink = TreeLink & { at: string };

type Place = { at: string; hops: number } | { fault: LinkFault };

interface Walk {
  name: string;
  at: string;
  hops: number;
  parts: string[];
  next: number;
}

// What macOS follows before ELOOP, and the longest path it opens
const MAX_HOPS = 32;
export const MAX_PATH = 1024;

const LEAVES: Place = { fault: "leaves" };
const UNRESOLVABLE: Place = { fault: "unresolvable" };

const parentOf = (name: string) => name.slice(0, Math.max(0, name.lastIndexOf("/")));

/**
 * Where every link of a tree leads, one component at a time as the disk does it: a target that
 * passes through another link continues from where that link leads (BP-1304). Read from the commit
 * alone, so nothing an earlier step left on the disk decides. Each link is walked once.
 */
function placesIn(tree: LinkTree): Map<string, Place> {
  const links = new Map(tree.links.map((link) => [asOnDisk(link.path), link]));
  const places = new Map<string, Place>();
  for (const name of sharedNames(tree, links)) places.set(name, UNRESOLVABLE);
  for (const [name, { target }] of links) if (target.length > MAX_PATH) places.set(name, UNRESOLVABLE);

  for (const start of links.keys()) {
    if (places.has(start)) continue;
    const walks = [startOf(start, links.get(start)!)];
    const open = new Set([start]);
    while (walks.length > 0) {
      const walk = walks[walks.length - 1];
      const result = advance(walk, links, places);
      if (typeof result !== "string") {
        places.set(walk.name, result);
        open.delete(walk.name);
        walks.pop();
      } else if (open.has(result)) {
        for (const { name } of walks) places.set(name, UNRESOLVABLE);
        break;
      } else {
        walks.push(startOf(result, links.get(result)!));
        open.add(result);
      }
    }
  }
  return places;
}

/** The links whose name the disk also gives to another entry, so that which one it opens is chance. */
function sharedNames(tree: LinkTree, links: Map<string, TreeLink>): Set<string> {
  const shared = new Set<string>();
  for (const path of tree.paths) {
    const name = asOnDisk(path);
    const link = links.get(name);
    if (link && link.path !== path) shared.add(name);
    for (let above = parentOf(name); above; above = parentOf(above)) {
      if (links.has(above)) shared.add(above);
    }
  }
  return shared;
}

function startOf(name: string, { target }: TreeLink): Walk {
  return { name, at: parentOf(name), hops: 1, parts: target.split("/"), next: 0 };
}

/** Walks until it is done, or until it needs the place of a link not walked yet, whose name it returns. */
function advance(walk: Walk, links: Map<string, TreeLink>, places: Map<string, Place>): Place | string {
  if (walk.parts.length > 1 && walk.parts[0] === "") return LEAVES;
  for (; walk.next < walk.parts.length; walk.next += 1) {
    const part = asOnDisk(walk.parts[walk.next]);
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (walk.at === "") return LEAVES;
      walk.at = parentOf(walk.at);
      continue;
    }
    // Inside the checkout and not somewhere a link may point: `.git` is agent-writable, holds hooks,
    // config and the object store, and no gate sees what is in it (BP-509 review)
    if (part === ".git") return LEAVES;

    const name = walk.at ? `${walk.at}/${part}` : part;
    if (name.length > MAX_PATH) return UNRESOLVABLE;
    if (!links.has(name)) {
      walk.at = name;
      continue;
    }
    const place = places.get(name);
    if (!place) return name;
    if ("fault" in place) return place;
    walk.hops += place.hops;
    if (walk.hops > MAX_HOPS) return UNRESOLVABLE;
    walk.at = place.at;
  }
  return { at: walk.at, hops: walk.hops };
}

export function faultsIn(tree: LinkTree): FaultyLink[] {
  const places = placesIn(tree);
  return tree.links.flatMap((link) => {
    const place = places.get(asOnDisk(link.path));
    return place && "fault" in place ? [{ ...link, fault: place.fault }] : [];
  });
}

/**
 * The links that lead out of the checkout, or nowhere that can be worked out, because of this
 * change: the ones it adds or rewrites, and the ones already there that it sends somewhere else.
 * A link that was already like that at the base is not this change's.
 */
export function faultyLinks(head: LinkTree, base: LinkTree, changed: ReadonlySet<string>): FaultyLink[] {
  const faults = faultsIn(head);
  const before = new Map(faultsIn(base).map(({ path, fault }) => [path, fault]));
  return faults.filter(({ path, fault }) => changed.has(path) || before.get(path) !== fault);
}

/** The links of a tree that lead somewhere in it, but for the ones named. */
export function placedLinks(tree: LinkTree, except: ReadonlySet<string>): PlacedLink[] {
  const places = placesIn(tree);
  return tree.links.flatMap((link) => {
    const place = places.get(asOnDisk(link.path));
    return place && "at" in place && !except.has(link.path) ? [{ ...link, at: place.at }] : [];
  });
}

interface Steps {
  next: Map<string, Steps>;
  leadsTo?: string;
}

/** What a name opens in a tree, and the links on the way there, all as the disk compares names. */
export function opener(tree: LinkTree): (name: string) => { at: string; through: string[] } {
  const root: Steps = { next: new Map() };
  for (const { path, at } of placedLinks(tree, new Set())) {
    let here = root;
    for (const part of asOnDisk(path).split("/")) {
      if (!here.next.has(part)) here.next.set(part, { next: new Map() });
      here = here.next.get(part)!;
    }
    here.leadsTo = asOnDisk(at);
  }
  return (name) => {
    const through: string[] = [];
    let at = name;
    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const parts = at.split("/");
      let here: Steps | undefined = root;
      let length = 0;
      while (here && here.leadsTo === undefined && length < parts.length) here = here.next.get(parts[length++]);
      if (here?.leadsTo === undefined) break;
      through.push(parts.slice(0, length).join("/"));
      at = [here.leadsTo, ...parts.slice(length)].filter(Boolean).join("/");
    }
    return { at, through };
  };
}

/** The links the change leaves as they are and sends elsewhere, by changing another one they pass through. */
export function redirectedLinks(head: LinkTree, base: LinkTree, changed: ReadonlySet<string>): TreeLink[] {
  const before = new Map(placedLinks(base, changed).map(({ path, at }) => [path, at]));
  return placedLinks(head, changed)
    .filter(({ path, at }) => before.get(path) !== at)
    .map(({ path, target }) => ({ path, target }));
}

export interface ReadThrough {
  path: string;
  through: string;
}

function within(name: string, folder: string): string | null {
  if (folder === "") return name;
  if (name === folder) return "";
  return name.startsWith(`${folder}/`) ? name.slice(folder.length + 1) : null;
}

/**
 * The files that a link gives a second name the rule refuses, each with that link (BP-1305).
 *
 * `standing` says what the rule could still refuse under a name, as a key, or "" for nothing. Two
 * ways to one folder with one key are one way, which is also what ends a walk through links that
 * lead into each other.
 */
export function readThroughLinks(files: string[], links: PlacedLink[], rule: (name: string) => boolean, standing: (name: string) => string): ReadThrough[] {
  const folders: { at: string; name: string; through: string }[] = [];
  const seen = new Set<string>();
  const enter = (link: PlacedLink, name: string, through: string) => {
    const key = standing(name);
    if (!key || seen.has(`${link.at}\0${key}`)) return;
    // A link up to a folder it is inside of adds no names
    const leadsUp = within(parentOf(asOnDisk(link.path)), link.at) !== null;
    if (leadsUp && rule(`${parentOf(name)}/x.yml`)) return;
    seen.add(`${link.at}\0${key}`);
    folders.push({ at: link.at, name, through });
  };

  const named = links.map((link) => ({ link, name: asOnDisk(link.path) }));
  for (const { link, name } of named) enter(link, name, link.path);
  // Grows while it is walked: a link inside a folder entered here is one more way in
  for (const folder of folders) {
    for (const { link, name } of named) {
      const rest = within(name, folder.at);
      if (rest) enter(link, `${folder.name}/${rest}`, folder.through);
    }
  }

  return files.flatMap((path) => {
    const name = asOnDisk(path);
    const folder = folders.find(({ at, name: prefix }) => {
      const rest = within(name, at);
      return rest !== null && rule(rest ? `${prefix}/${rest}` : prefix);
    });
    return folder ? [{ path, through: folder.through }] : [];
  });
}
