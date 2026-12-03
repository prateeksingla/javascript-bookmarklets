#!/usr/bin/env -S deno run --allow-read --allow-net
/**
 * ncdu-viz: Single self-contained Deno script to browse and visualize ncdu JSON exports.
 *
 * Usage:
 *   deno run --allow-read --allow-net ncdu_viz.ts [path/to/scan.json] [--port 8787] [--no-open]
 */

const FLAG_EXCLUDED = 1 << 0;
const FLAG_NOTREG = 1 << 1;
const FLAG_READ_ERROR = 1 << 2;
const FLAG_HLNKC = 1 << 3;
const FLAG_DUP_HLNK = 1 << 4;

type Metric = "dsize" | "asize";
type SortField = "dsize" | "asize" | "name" | "items";

interface NcduRawEntry {
  name?: string;
  asize?: number;
  dsize?: number;
  dev?: number;
  ino?: number;
  nlink?: number;
  hlnkc?: boolean;
  notreg?: boolean;
  excluded?: string;
  read_error?: boolean;
  err?: boolean;
  suberr?: boolean;
  mtime?: number;
}

interface ScanMeta {
  progname: string;
  progver: string;
  timestamp: number | null;
  majorVer: number;
  minorVer: number;
  truncated: boolean;
  sourceLabel: string;
  parseMs: number;
  indexMs: number;
}

interface VizNode {
  id: number;
  name: string;
  size: number;
  dsize: number;
  asize: number;
  isDir: boolean;
  files: number;
  dirs: number;
  flags: number;
  isOther?: boolean;
  otherCount?: number;
  children?: VizNode[];
}

export class NcduIndex {
  readonly count: number;
  readonly meta: ScanMeta;
  readonly parent: Int32Array;
  readonly name: string[];
  readonly isDir: Uint8Array;
  readonly flags: Uint8Array;
  readonly ownDsize: Float64Array;
  readonly ownAsize: Float64Array;
  readonly dsize: Float64Array;
  readonly asize: Float64Array;
  readonly fileCount: Uint32Array;
  readonly dirCount: Uint32Array;
  readonly childOffset: Int32Array;
  readonly childLen: Uint32Array;
  readonly childIds: Int32Array;
  readonly excludedReason = new Map<number, string>();
  readonly nlinkMap = new Map<number, number>();
  readonly uniqueDsize: number;
  readonly dupHlnkFiles: number;
  readonly dupHlnkBytes: number;

  private constructor(
    count: number,
    meta: ScanMeta,
    parent: Int32Array,
    name: string[],
    isDir: Uint8Array,
    flags: Uint8Array,
    ownDsize: Float64Array,
    ownAsize: Float64Array,
    dsize: Float64Array,
    asize: Float64Array,
    fileCount: Uint32Array,
    dirCount: Uint32Array,
    childOffset: Int32Array,
    childLen: Uint32Array,
    childIds: Int32Array,
    excludedReason: Map<number, string>,
    nlinkMap: Map<number, number>,
    uniqueDsize: number,
    dupHlnkFiles: number,
    dupHlnkBytes: number,
  ) {
    this.count = count;
    this.meta = meta;
    this.parent = parent;
    this.name = name;
    this.isDir = isDir;
    this.flags = flags;
    this.ownDsize = ownDsize;
    this.ownAsize = ownAsize;
    this.dsize = dsize;
    this.asize = asize;
    this.fileCount = fileCount;
    this.dirCount = dirCount;
    this.childOffset = childOffset;
    this.childLen = childLen;
    this.childIds = childIds;
    this.excludedReason = excludedReason;
    this.nlinkMap = nlinkMap;
    this.uniqueDsize = uniqueDsize;
    this.dupHlnkFiles = dupHlnkFiles;
    this.dupHlnkBytes = dupHlnkBytes;
  }

  static fromJsonText(text: string, sourceLabel: string): NcduIndex {
    const t0 = performance.now();
    let truncated = false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const repaired = repairTruncatedJson(text);
      parsed = JSON.parse(repaired);
      truncated = true;
    }
    const parseMs = performance.now() - t0;

    if (!Array.isArray(parsed) || parsed.length < 4) {
      throw new Error("Invalid ncdu JSON format: expected [major, minor, metadata, root].");
    }

    const majorVer = Number(parsed[0]) || 1;
    const minorVer = Number(parsed[1]) || 0;
    const infoObj = (parsed[2] && typeof parsed[2] === "object") ? parsed[2] as Record<string, unknown> : {};
    const rootRaw = parsed[3];

    const t1 = performance.now();

    // Pass 1: iterative count of nodes and edges
    let nodeCount = 0;
    let edgeCount = 0;
    const countStack: unknown[] = [rootRaw];
    while (countStack.length > 0) {
      const item = countStack.pop();
      if (Array.isArray(item)) {
        if (item.length === 0) continue;
        nodeCount++;
        for (let i = 1; i < item.length; i++) {
          edgeCount++;
          countStack.push(item[i]);
        }
      } else if (item && typeof item === "object") {
        nodeCount++;
      }
    }

    if (nodeCount === 0) {
      throw new Error("ncdu JSON contains no entries.");
    }

    const parent = new Int32Array(nodeCount);
    const name = new Array<string>(nodeCount);
    const isDir = new Uint8Array(nodeCount);
    const flags = new Uint8Array(nodeCount);
    const ownDsize = new Float64Array(nodeCount);
    const ownAsize = new Float64Array(nodeCount);
    const dsize = new Float64Array(nodeCount);
    const asize = new Float64Array(nodeCount);
    const fileCount = new Uint32Array(nodeCount);
    const dirCount = new Uint32Array(nodeCount);
    const childOffset = new Int32Array(nodeCount);
    const childLen = new Uint32Array(nodeCount);
    const childIds = new Int32Array(edgeCount);
    const excludedReason = new Map<number, string>();
    const nlinkMap = new Map<number, number>();
    const seenInodes = new Set<string>();

    let uniqueDsize = 0;
    let dupHlnkFiles = 0;
    let dupHlnkBytes = 0;

    // Pass 2: DFS pre-order assignment so parentId < childId always holds
    interface StackFrame {
      raw: unknown;
      parentId: number;
      inheritedDev: number;
    }

    const stack: StackFrame[] = [{ raw: rootRaw, parentId: -1, inheritedDev: 0 }];
    let nextId = 0;

    while (stack.length > 0) {
      const frame = stack.pop()!;
      const raw = frame.raw;
      let entry: NcduRawEntry;
      let dir = false;
      let childrenCount = 0;

      if (Array.isArray(raw)) {
        if (raw.length === 0) continue;
        dir = true;
        entry = (raw[0] && typeof raw[0] === "object") ? raw[0] as NcduRawEntry : {};
        childrenCount = raw.length - 1;
      } else if (raw && typeof raw === "object") {
        entry = raw as NcduRawEntry;
      } else {
        continue;
      }

      const id = nextId++;
      parent[id] = frame.parentId;
      name[id] = typeof entry.name === "string" ? entry.name : "(unnamed)";
      isDir[id] = dir ? 1 : 0;

      const dev = entry.dev ?? frame.inheritedDev;
      const d = Number(entry.dsize) || 0;
      const a = Number(entry.asize) || 0;
      ownDsize[id] = d;
      ownAsize[id] = a;
      dsize[id] = d;
      asize[id] = a;

      let f = 0;
      if (entry.excluded !== undefined) {
        f |= FLAG_EXCLUDED;
        excludedReason.set(id, String(entry.excluded));
      }
      if (entry.notreg) f |= FLAG_NOTREG;
      if (entry.read_error || entry.err || entry.suberr) f |= FLAG_READ_ERROR;
      if (entry.hlnkc) {
        f |= FLAG_HLNKC;
        if (entry.nlink && entry.nlink > 1) nlinkMap.set(id, entry.nlink);
      }

      if (!dir && entry.ino !== undefined && (entry.hlnkc || (entry.nlink && entry.nlink > 1))) {
        const key = `${dev}:${entry.ino}`;
        if (seenInodes.has(key)) {
          f |= FLAG_DUP_HLNK;
          dupHlnkFiles++;
          dupHlnkBytes += d;
        } else {
          seenInodes.add(key);
          uniqueDsize += d;
        }
      } else {
        uniqueDsize += d;
      }

      flags[id] = f;
      childLen[id] = childrenCount;

      if (dir && childrenCount > 0) {
        // Push in reverse so children are popped in original order
        const arr = raw as unknown[];
        for (let i = arr.length - 1; i >= 1; i--) {
          stack.push({ raw: arr[i], parentId: id, inheritedDev: dev });
        }
      }
    }

    // Pass 3: Bottom-up aggregation (safe because parent[id] < id)
    for (let id = nodeCount - 1; id >= 1; id--) {
      const p = parent[id];
      dsize[p] += dsize[id];
      asize[p] += asize[id];
      fileCount[p] += fileCount[id] + (isDir[id] ? 0 : 1);
      dirCount[p] += dirCount[id] + (isDir[id] ? 1 : 0);
    }

    // Pass 4: Build CSR child index arrays
    let cursor = 0;
    for (let id = 0; id < nodeCount; id++) {
      childOffset[id] = cursor;
      cursor += childLen[id];
    }
    const writePos = new Int32Array(childOffset);
    for (let id = 1; id < nodeCount; id++) {
      const p = parent[id];
      childIds[writePos[p]++] = id;
    }

    // Pass 5: Default-sort every directory's children by dsize desc
    for (let id = 0; id < nodeCount; id++) {
      const len = childLen[id];
      if (len > 1) {
        const start = childOffset[id];
        const slice = childIds.subarray(start, start + len);
        slice.sort((a, b) => dsize[b] - dsize[a] || asize[b] - asize[a]);
      }
    }

    const indexMs = performance.now() - t1;
    const meta: ScanMeta = {
      progname: typeof infoObj.progname === "string" ? infoObj.progname : "ncdu",
      progver: typeof infoObj.progver === "string" ? infoObj.progver : "",
      timestamp: typeof infoObj.timestamp === "number" ? infoObj.timestamp : null,
      majorVer,
      minorVer,
      truncated,
      sourceLabel,
      parseMs: Math.round(parseMs),
      indexMs: Math.round(indexMs),
    };

    return new NcduIndex(
      nodeCount,
      meta,
      parent,
      name,
      isDir,
      flags,
      ownDsize,
      ownAsize,
      dsize,
      asize,
      fileCount,
      dirCount,
      childOffset,
      childLen,
      childIds,
      excludedReason,
      nlinkMap,
      uniqueDsize,
      dupHlnkFiles,
      dupHlnkBytes,
    );
  }

  getPath(id: number): string {
    const parts: string[] = [];
    let cur = id;
    while (cur >= 0) {
      parts.push(this.name[cur]);
      cur = this.parent[cur];
    }
    parts.reverse();
    if (parts.length === 1) return parts[0];
    const root = parts[0].endsWith("/") ? parts[0].slice(0, -1) : parts[0];
    parts[0] = root;
    return parts.join("/") || "/";
  }

  getBreadcrumbs(id: number): Array<{ id: number; name: string }> {
    const crumbs: Array<{ id: number; name: string }> = [];
    let cur = id;
    while (cur >= 0) {
      crumbs.push({ id: cur, name: this.name[cur] });
      cur = this.parent[cur];
    }
    crumbs.reverse();
    return crumbs;
  }

  getChildrenSorted(id: number, sort: SortField, dir: "asc" | "desc"): Int32Array {
    const start = this.childOffset[id];
    const len = this.childLen[id];
    const slice = this.childIds.subarray(start, start + len);
    if (sort === "dsize" && dir === "desc") return slice;

    const copy = new Int32Array(slice);
    const mult = dir === "asc" ? 1 : -1;
    copy.sort((a, b) => {
      if (sort === "dsize") return mult * (this.dsize[a] - this.dsize[b]);
      if (sort === "asize") return mult * (this.asize[a] - this.asize[b]);
      if (sort === "items") {
        const ia = this.fileCount[a] + this.dirCount[a];
        const ib = this.fileCount[b] + this.dirCount[b];
        return mult * (ia - ib);
      }
      return mult * this.name[a].localeCompare(this.name[b], undefined, { sensitivity: "base" });
    });
    return copy;
  }

  serializeItem(id: number) {
    return {
      id,
      parentId: this.parent[id],
      name: this.name[id],
      isDir: this.isDir[id] === 1,
      dsize: this.dsize[id],
      asize: this.asize[id],
      ownDsize: this.ownDsize[id],
      ownAsize: this.ownAsize[id],
      files: this.fileCount[id],
      dirs: this.dirCount[id],
      childCount: this.childLen[id],
      flags: this.flags[id],
      excluded: this.excludedReason.get(id) ?? null,
      nlink: this.nlinkMap.get(id) ?? null,
    };
  }

  buildVizTree(rootId: number, metric: Metric, maxDepth = 4): VizNode {
    const metricArr = metric === "dsize" ? this.dsize : this.asize;
    const rootSize = Math.max(metricArr[rootId], 0);
    let budget = 480;

    const makeViz = (id: number): VizNode => ({
      id,
      name: this.name[id],
      size: metricArr[id],
      dsize: this.dsize[id],
      asize: this.asize[id],
      isDir: this.isDir[id] === 1,
      files: this.fileCount[id],
      dirs: this.dirCount[id],
      flags: this.flags[id],
    });

    const rootViz = makeViz(rootId);
    let frontier: Array<{ viz: VizNode; id: number }> = [{ viz: rootViz, id: rootId }];

    for (let depth = 0; depth < maxDepth && frontier.length > 0 && budget > 0; depth++) {
      // Expand largest nodes first within this level so budget isn't starved by early siblings
      frontier.sort((a, b) => b.viz.size - a.viz.size);
      const nextFrontier: Array<{ viz: VizNode; id: number }> = [];
      const maxPerLevel = depth === 0 ? 32 : depth === 1 ? 16 : 8;
      const minFraction = depth === 0 ? 0.002 : depth === 1 ? 0.006 : 0.012;
      const minSize = rootSize * minFraction;

      for (const item of frontier) {
        if (budget <= 0) break;
        if (!this.isDir[item.id] || this.childLen[item.id] === 0) continue;
        if (depth > 0 && item.viz.size < minSize) continue;

        const children = this.getChildrenSorted(item.id, metric, "desc");
        const outChildren: VizNode[] = [];
        let otherSize = 0;
        let otherDsize = 0;
        let otherAsize = 0;
        let otherFiles = 0;
        let otherDirs = 0;
        let otherCount = 0;

        for (let i = 0; i < children.length; i++) {
          const cid = children[i];
          const cSize = metricArr[cid];
          if (cSize <= 0 && depth > 0) continue;

          if (outChildren.length < maxPerLevel && budget > 0 && (i < 5 || cSize >= minSize)) {
            budget--;
            const childViz = makeViz(cid);
            outChildren.push(childViz);
            if (this.isDir[cid] === 1 && this.childLen[cid] > 0) {
              nextFrontier.push({ viz: childViz, id: cid });
            }
          } else {
            otherCount++;
            otherSize += cSize;
            otherDsize += this.dsize[cid];
            otherAsize += this.asize[cid];
            otherFiles += this.fileCount[cid] + (this.isDir[cid] ? 0 : 1);
            otherDirs += this.dirCount[cid] + (this.isDir[cid] ? 1 : 0);
          }
        }

        if (otherCount > 0 && otherSize > 0) {
          outChildren.push({
            id: -1,
            name: `Other (${otherCount.toLocaleString()} items)`,
            size: otherSize,
            dsize: otherDsize,
            asize: otherAsize,
            isDir: false,
            files: otherFiles,
            dirs: otherDirs,
            flags: 0,
            isOther: true,
            otherCount,
          });
        }

        if (outChildren.length > 0) {
          item.viz.children = outChildren;
        }
      }

      frontier = nextFrontier;
    }

    return rootViz;
  }

  search(opts: {
    query: string;
    rootId: number;
    type: "all" | "file" | "dir";
    minSize: number;
    ext: string;
    metric: Metric;
    limit: number;
  }) {
    const qRaw = opts.query.trim().toLowerCase();
    const usePath = qRaw.includes("/");
    const hasGlob = qRaw.includes("*") || qRaw.includes("?");
    let regex: RegExp | null = null;
    if (qRaw && hasGlob) {
      const escaped = qRaw.replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".");
      regex = new RegExp(escaped, "i");
    }

    const extFilter = opts.ext.trim().toLowerCase().replace(/^\./, "");
    const metricArr = opts.metric === "dsize" ? this.dsize : this.asize;

    const matches: number[] = [];
    let totalMatchedBytes = 0;

    const checkNode = (id: number) => {
      if (opts.type === "file" && this.isDir[id] === 1) return;
      if (opts.type === "dir" && this.isDir[id] === 0) return;
      const sz = metricArr[id];
      if (sz < opts.minSize) return;

      if (extFilter) {
        if (this.isDir[id] === 1) return;
        const ext = getExtension(this.name[id]);
        if (ext !== extFilter) return;
      }

      if (qRaw) {
        const target = usePath ? this.getPath(id).toLowerCase() : this.name[id].toLowerCase();
        if (regex) {
          if (!regex.test(target)) return;
        } else if (!target.includes(qRaw)) {
          return;
        }
      }

      matches.push(id);
      if (this.isDir[id] === 0 || opts.type === "dir") {
        totalMatchedBytes += sz;
      }
    };

    if (opts.rootId === 0) {
      for (let id = 1; id < this.count; id++) {
        checkNode(id);
      }
    } else {
      const stack = [opts.rootId];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        const start = this.childOffset[cur];
        const len = this.childLen[cur];
        for (let i = 0; i < len; i++) {
          const cid = this.childIds[start + i];
          checkNode(cid);
          if (this.isDir[cid] === 1 && this.childLen[cid] > 0) {
            stack.push(cid);
          }
        }
      }
    }

    matches.sort((a, b) => metricArr[b] - metricArr[a]);
    const capped = matches.slice(0, opts.limit);

    return {
      totalMatches: matches.length,
      totalMatchedBytes,
      items: capped.map((id) => ({
        ...this.serializeItem(id),
        path: this.getPath(id),
      })),
    };
  }

  getInsights(rootId: number, metric: Metric) {
    const metricArr = metric === "dsize" ? this.dsize : this.asize;
    const extStats = new Map<string, { ext: string; category: string; count: number; size: number }>();
    const buckets = [
      { label: "0 B", min: 0, max: 0, count: 0, size: 0 },
      { label: "1 B – 4 KB", min: 1, max: 4096, count: 0, size: 0 },
      { label: "4 KB – 1 MB", min: 4097, max: 1024 * 1024, count: 0, size: 0 },
      { label: "1 – 10 MB", min: 1024 * 1024 + 1, max: 10 * 1024 * 1024, count: 0, size: 0 },
      { label: "10 – 100 MB", min: 10 * 1024 * 1024 + 1, max: 100 * 1024 * 1024, count: 0, size: 0 },
      { label: "100 MB – 1 GB", min: 100 * 1024 * 1024 + 1, max: 1024 * 1024 * 1024, count: 0, size: 0 },
      { label: "> 1 GB", min: 1024 * 1024 * 1024 + 1, max: Infinity, count: 0, size: 0 },
    ];

    const topFiles: number[] = [];
    const topDirs: number[] = [];
    const flagged: Array<{
      id: number;
      parentId: number;
      name: string;
      path: string;
      isDir: boolean;
      size: number;
      flags: number;
      excluded: string | null;
      nlink: number | null;
    }> = [];

    const pushTop = (arr: number[], id: number, maxLen: number) => {
      const sz = metricArr[id];
      if (arr.length < maxLen || sz > metricArr[arr[arr.length - 1]]) {
        arr.push(id);
        arr.sort((a, b) => metricArr[b] - metricArr[a]);
        if (arr.length > maxLen) arr.length = maxLen;
      }
    };

    const stack = [rootId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur !== rootId) {
        const f = this.flags[cur];
        if (f & (FLAG_EXCLUDED | FLAG_READ_ERROR | FLAG_NOTREG | FLAG_HLNKC)) {
          if (flagged.length < 150) {
            flagged.push({
              id: cur,
              parentId: this.parent[cur],
              name: this.name[cur],
              path: this.getPath(cur),
              isDir: this.isDir[cur] === 1,
              size: metricArr[cur],
              flags: f,
              excluded: this.excludedReason.get(cur) ?? null,
              nlink: this.nlinkMap.get(cur) ?? null,
            });
          }
        }
      }

      if (this.isDir[cur] === 1) {
        if (cur !== rootId) {
          pushTop(topDirs, cur, 20);
        }
        const start = this.childOffset[cur];
        const len = this.childLen[cur];
        for (let i = 0; i < len; i++) {
          stack.push(this.childIds[start + i]);
        }
      } else {
        const sz = metricArr[cur];
        pushTop(topFiles, cur, 25);

        const ext = getExtension(this.name[cur]);
        const key = ext || "(no ext)";
        let rec = extStats.get(key);
        if (!rec) {
          rec = { ext: key, category: classifyExtension(ext), count: 0, size: 0 };
          extStats.set(key, rec);
        }
        rec.count++;
        rec.size += sz;

        if (sz <= 0) {
          buckets[0].count++;
        } else if (sz <= 4096) {
          buckets[1].count++;
          buckets[1].size += sz;
        } else if (sz <= 1048576) {
          buckets[2].count++;
          buckets[2].size += sz;
        } else if (sz <= 10485760) {
          buckets[3].count++;
          buckets[3].size += sz;
        } else if (sz <= 104857600) {
          buckets[4].count++;
          buckets[4].size += sz;
        } else if (sz <= 1073741824) {
          buckets[5].count++;
          buckets[5].size += sz;
        } else {
          buckets[6].count++;
          buckets[6].size += sz;
        }
      }
    }

    const sortedExts = Array.from(extStats.values())
      .sort((a, b) => b.size - a.size || b.count - a.count);

    const catMap = new Map<string, { category: string; count: number; size: number }>();
    for (const item of sortedExts) {
      let c = catMap.get(item.category);
      if (!c) {
        c = { category: item.category, count: 0, size: 0 };
        catMap.set(item.category, c);
      }
      c.count += item.count;
      c.size += item.size;
    }

    return {
      rootId,
      rootSize: metricArr[rootId],
      extensions: sortedExts.slice(0, 20),
      categories: Array.from(catMap.values()).sort((a, b) => b.size - a.size),
      histogram: buckets,
      topFiles: topFiles.map((id) => ({
        ...this.serializeItem(id),
        path: this.getPath(id),
      })),
      topDirs: topDirs.map((id) => ({
        ...this.serializeItem(id),
        path: this.getPath(id),
      })),
      flagged,
    };
  }
}

function getExtension(filename: string): string {
  const base = filename.startsWith(".") ? filename.slice(1) : filename;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  const ext = base.slice(dot + 1).toLowerCase();
  return ext.length <= 12 ? ext : "";
}

function classifyExtension(ext: string): string {
  if (!ext) return "Other";
  if (["mp4", "mov", "mkv", "avi", "webm", "m4v", "mp3", "m4a", "wav", "flac", "aac", "ogg", "jpg", "jpeg", "png", "gif", "webp", "heic", "svg", "raw", "cr2", "psd", "tiff", "bmp", "ico"].includes(ext)) {
    return "Media";
  }
  if (["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "dmg", "iso", "pkg", "deb", "rpm", "apk", "aab", "ipa", "jar", "war", "whl"].includes(ext)) {
    return "Archives & Packages";
  }
  if (["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "md", "rtf", "epub", "pages", "numbers", "key"].includes(ext)) {
    return "Documents";
  }
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java", "kt", "swift", "c", "cpp", "h", "hpp", "cs", "rb", "php", "sh", "zsh", "bash", "html", "css", "scss", "json", "yaml", "yml", "toml", "xml", "sql", "dart", "vue", "svelte"].includes(ext)) {
    return "Code & Config";
  }
  if (["db", "sqlite", "sqlite3", "parquet", "bin", "dat", "idx", "pack", "cache", "log", "ldb", "sst", "wasm", "dylib", "so", "dll", "a", "o", "class", "pyc", "gguf", "safetensors", "onnx", "pt", "ckpt", "img", "qcow2", "vmdk", "pdiparams", "pdmodel"].includes(ext)) {
    return "Data, Cache & Binaries";
  }
  return "Other";
}

/**
 * Repairs JSON truncated mid-stream (e.g. interrupted ncdu export) by tracking
 * string/container nesting iteratively and closing open structures cleanly.
 */
function repairTruncatedJson(rawText: string): string {
  let end = rawText.length;

  while (end > 0) {
    const stack: number[] = [];
    let inString = false;
    let escape = false;
    let lastSafeCut = -1; // index right after a completed element or opening `[`

    for (let i = 0; i < end; i++) {
      const c = rawText.charCodeAt(i);
      if (inString) {
        if (escape) {
          escape = false;
        } else if (c === 92) {
          escape = true;
        } else if (c === 34) {
          inString = false;
        }
      } else {
        if (c === 34) {
          inString = true;
        } else if (c === 91) {
          stack.push(93); // ]
          lastSafeCut = i + 1;
        } else if (c === 123) {
          stack.push(125); // }
        } else if (c === 93 || c === 125) {
          stack.pop();
          if (stack.length > 0 && stack[stack.length - 1] === 93) {
            lastSafeCut = i + 1;
          }
        } else if (c === 44 && stack.length > 0 && stack[stack.length - 1] === 93) {
          lastSafeCut = i;
        }
      }
    }

    // If ended cleanly inside an array (no unclosed string or unclosed object)
    if (!inString && (stack.length === 0 || stack[stack.length - 1] !== 125)) {
      let body = rawText.slice(0, end).trimEnd();
      if (body.endsWith(",")) body = body.slice(0, -1);
      // Recompute stack if trailing comma changed nothing structurally
      let suffix = "";
      for (let i = stack.length - 1; i >= 0; i--) {
        suffix += String.fromCharCode(stack[i]);
      }
      return body + suffix;
    }

    // Otherwise, truncate back to lastSafeCut and re-close
    if (lastSafeCut > 0 && lastSafeCut < end) {
      end = lastSafeCut;
    } else {
      throw new Error("Unable to repair malformed JSON file.");
    }
  }

  throw new Error("Empty or unrecoverable JSON input.");
}

// ---------------------------------------------------------------------------
// Embedded Single-File Web UI (HTML + CSS + JS, zero external dependencies)
// ---------------------------------------------------------------------------
export const INDEX_HTML = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>ncdu-viz · Disk Usage Explorer</title>
<style>
  :root {
    --bg: #0b0e14;
    --bg-elev: #121722;
    --bg-card: #161c29;
    --bg-hover: #1e2638;
    --bg-active: #243049;
    --border: #252f42;
    --text: #e6edf7;
    --text-dim: #8b9bb4;
    --text-muted: #5f6f8a;
    --accent: #58a6ff;
    --accent-soft: rgba(88, 166, 255, 0.14);
    --green: #3fb950;
    --amber: #d29922;
    --red: #f85149;
    --purple: #a371f7;
    --cyan: #39c5cf;
    --shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  }
  [data-theme="light"] {
    --bg: #f4f6fa;
    --bg-elev: #ffffff;
    --bg-card: #ffffff;
    --bg-hover: #eef2f8;
    --bg-active: #e0e8f5;
    --border: #d8e0ec;
    --text: #172030;
    --text-dim: #52627a;
    --text-muted: #7f8fa6;
    --accent: #0969da;
    --accent-soft: rgba(9, 105, 218, 0.1);
    --green: #1a7f37;
    --amber: #9a6700;
    --red: #cf222e;
    --purple: #8250df;
    --cyan: #0b7b86;
    --shadow: 0 8px 24px rgba(15, 23, 42, 0.08);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    background: var(--bg); color: var(--text);
    font-family: var(--sans); font-size: 13px;
    overflow: hidden;
  }
  button, input, select {
    font-family: inherit; font-size: inherit; color: inherit;
  }
  .app {
    display: flex; flex-direction: column; height: 100vh; width: 100vw;
  }
  /* Header */
  .topbar {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; padding: 10px 16px;
    background: var(--bg-elev); border-bottom: 1px solid var(--border);
    flex-shrink: 0; flex-wrap: wrap;
  }
  .brand {
    display: flex; align-items: center; gap: 10px; min-width: 0;
  }
  .logo {
    width: 28px; height: 28px; border-radius: 8px;
    background: conic-gradient(from 140deg, #58a6ff, #a371f7, #39c5cf, #3fb950, #58a6ff);
    display: grid; place-items: center; flex-shrink: 0;
  }
  .logo-inner {
    width: 12px; height: 12px; border-radius: 50%; background: var(--bg-elev);
  }
  .brand-title { font-weight: 700; font-size: 15px; letter-spacing: -0.01em; }
  .meta-pills {
    display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  }
  .pill {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 3px 8px; border-radius: 999px;
    background: var(--bg-card); border: 1px solid var(--border);
    color: var(--text-dim); font-size: 11px; white-space: nowrap;
  }
  .pill.warn {
    border-color: rgba(210, 153, 34, 0.5);
    color: var(--amber); background: rgba(210, 153, 34, 0.1);
  }
  .controls {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  }
  .seg {
    display: inline-flex; background: var(--bg); border: 1px solid var(--border);
    border-radius: 8px; padding: 2px;
  }
  .seg button {
    border: none; background: transparent; padding: 4px 10px;
    border-radius: 6px; cursor: pointer; color: var(--text-dim); font-weight: 500;
  }
  .seg button.active {
    background: var(--bg-active); color: var(--text);
  }
  .btn {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 10px; border-radius: 7px; cursor: pointer;
    background: var(--bg-card); border: 1px solid var(--border);
    color: var(--text); font-weight: 500; transition: background 0.12s;
  }
  .btn:hover { background: var(--bg-hover); }
  .btn:disabled { opacity: 0.4; cursor: default; }
  .btn-primary {
    background: var(--accent); border-color: var(--accent); color: #fff;
  }
  .btn-primary:hover { filter: brightness(1.08); background: var(--accent); }

  /* Breadcrumb & KPI bar */
  .subbar {
    display: flex; align-items: center; justify-content: space-between;
    gap: 12px; padding: 8px 16px;
    background: var(--bg); border-bottom: 1px solid var(--border);
    flex-shrink: 0; flex-wrap: wrap;
  }
  .nav-group {
    display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;
  }
  .breadcrumbs {
    display: flex; align-items: center; gap: 2px;
    overflow-x: auto; white-space: nowrap; scrollbar-width: none;
    padding: 2px 4px;
  }
  .breadcrumbs::-webkit-scrollbar { display: none; }
  .crumb {
    padding: 3px 7px; border-radius: 5px; cursor: pointer;
    color: var(--text-dim); font-family: var(--mono); font-size: 12px;
    border: none; background: transparent;
  }
  .crumb:hover { background: var(--bg-hover); color: var(--text); }
  .crumb.current { color: var(--text); font-weight: 600; background: var(--accent-soft); }
  .crumb-sep { color: var(--text-muted); user-select: none; }

  .kpis {
    display: flex; align-items: center; gap: 14px; flex-shrink: 0;
  }
  .kpi { display: flex; flex-direction: column; align-items: flex-end; }
  .kpi-val { font-weight: 700; font-size: 13px; font-family: var(--mono); }
  .kpi-lbl { font-size: 10px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }

  /* Main Split Workspace */
  .workspace {
    display: grid;
    grid-template-columns: minmax(360px, 46%) 1fr;
    flex: 1; min-height: 0; overflow: hidden;
  }
  @media (max-width: 980px) {
    .workspace { grid-template-columns: 1fr; grid-template-rows: 46% 1fr; }
  }

  .viz-pane {
    display: flex; flex-direction: column;
    border-right: 1px solid var(--border);
    background: var(--bg-elev); min-height: 0; overflow: hidden;
  }
  .pane-tabs {
    display: flex; align-items: center; justify-content: space-between;
    padding: 8px 12px; border-bottom: 1px solid var(--border); gap: 8px;
  }
  .tab-list { display: flex; gap: 4px; }
  .tab-btn {
    border: 1px solid transparent; background: transparent;
    padding: 5px 10px; border-radius: 6px; cursor: pointer;
    color: var(--text-dim); font-weight: 500;
  }
  .tab-btn:hover { background: var(--bg-hover); color: var(--text); }
  .tab-btn.active {
    background: var(--accent-soft); color: var(--accent);
    border-color: rgba(88, 166, 255, 0.3);
  }
  .viz-body {
    flex: 1; min-height: 0; position: relative;
    display: flex; flex-direction: column; overflow: hidden;
  }
  .sunburst-wrap {
    flex: 1; min-height: 0; display: grid; place-items: center; padding: 12px; position: relative;
  }
  svg#sunburstSvg {
    width: 100%; height: 100%; max-width: 540px; max-height: 540px;
    user-select: none;
  }
  .sunburst-slice {
    cursor: pointer; transition: opacity 0.12s, filter 0.12s;
    stroke: var(--bg-elev); stroke-width: 1.2px;
  }
  .sunburst-slice:hover, .sunburst-slice.hi {
    filter: brightness(1.18); stroke: var(--text); stroke-width: 1.8px;
  }
  .sunburst-center { cursor: pointer; }
  .treemap-wrap {
    flex: 1; min-height: 0; padding: 10px; position: relative;
  }
  canvas#treemapCanvas {
    width: 100%; height: 100%; display: block; border-radius: 8px; cursor: pointer;
  }
  .insights-wrap {
    flex: 1; min-height: 0; overflow-y: auto; padding: 14px;
    display: flex; flex-direction: column; gap: 16px;
  }
  .card {
    background: var(--bg-card); border: 1px solid var(--border);
    border-radius: 10px; padding: 12px;
  }
  .card h3 {
    margin: 0 0 10px 0; font-size: 12px; text-transform: uppercase;
    letter-spacing: 0.05em; color: var(--text-dim);
    display: flex; align-items: center; justify-content: space-between;
  }
  .bar-row {
    display: grid; grid-template-columns: 92px 1fr 78px 54px;
    align-items: center; gap: 8px; margin-bottom: 6px; font-size: 12px;
  }
  .bar-track {
    height: 8px; background: var(--bg); border-radius: 999px; overflow: hidden;
  }
  .bar-fill { height: 100%; border-radius: 999px; }
  .mono { font-family: var(--mono); }
  .right { text-align: right; }
  .dim { color: var(--text-dim); }
  .muted { color: var(--text-muted); }

  /* Right Browser Pane */
  .browser-pane {
    display: flex; flex-direction: column; min-height: 0; overflow: hidden;
    background: var(--bg);
  }
  .searchbar {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 12px; border-bottom: 1px solid var(--border);
    background: var(--bg-elev); flex-wrap: wrap;
  }
  .search-input-wrap {
    position: relative; flex: 1; min-width: 180px;
  }
  .search-input {
    width: 100%; padding: 6px 28px 6px 10px; border-radius: 7px;
    background: var(--bg); border: 1px solid var(--border);
    outline: none;
  }
  .search-input:focus { border-color: var(--accent); }
  .search-clear {
    position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
    border: none; background: transparent; color: var(--text-muted);
    cursor: pointer; padding: 2px 5px; display: none;
  }
  .search-clear.show { display: block; }
  .filter-sel {
    padding: 5px 8px; border-radius: 7px;
    background: var(--bg); border: 1px solid var(--border);
  }

  .table-wrap {
    flex: 1; min-height: 0; overflow-y: auto;
  }
  table.files {
    width: 100%; border-collapse: collapse; table-layout: fixed;
  }
  table.files thead th {
    position: sticky; top: 0; z-index: 2;
    background: var(--bg-elev); border-bottom: 1px solid var(--border);
    padding: 7px 10px; text-align: left; font-size: 11px;
    text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-dim);
    cursor: pointer; user-select: none;
  }
  table.files thead th:hover { color: var(--text); }
  table.files tbody tr {
    border-bottom: 1px solid rgba(128, 145, 175, 0.08);
    cursor: pointer;
  }
  table.files tbody tr:hover { background: var(--bg-hover); }
  table.files tbody tr.selected { background: var(--bg-active); }
  table.files td {
    padding: 6px 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    vertical-align: middle;
  }
  .name-cell {
    display: flex; align-items: center; gap: 7px; min-width: 0;
  }
  .name-text {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .subpath {
    font-size: 11px; color: var(--text-muted); font-family: var(--mono);
    overflow: hidden; text-overflow: ellipsis;
  }
  .badge {
    font-size: 10px; padding: 1px 5px; border-radius: 4px;
    border: 1px solid var(--border); color: var(--text-dim); flex-shrink: 0;
  }
  .badge.err { color: var(--red); border-color: rgba(248,81,73,0.4); }
  .badge.excl { color: var(--amber); border-color: rgba(210,153,34,0.4); }
  .badge.hlnk { color: var(--purple); border-color: rgba(163,113,247,0.4); }
  .badge.notreg { color: var(--cyan); border-color: rgba(57,197,207,0.4); }

  .pct-bar-wrap {
    display: flex; align-items: center; gap: 6px;
  }
  .pct-bar {
    flex: 1; height: 7px; background: var(--bg-elev);
    border-radius: 999px; overflow: hidden; border: 1px solid var(--border);
  }
  .pct-fill { height: 100%; border-radius: 999px; }

  .row-actions {
    opacity: 0; display: flex; justify-content: flex-end; gap: 4px;
  }
  tr:hover .row-actions, tr.selected .row-actions { opacity: 1; }
  .icon-btn {
    border: 1px solid var(--border); background: var(--bg-card);
    border-radius: 5px; padding: 2px 6px; font-size: 11px; cursor: pointer;
  }
  .icon-btn:hover { background: var(--bg-hover); }

  .statusbar {
    display: flex; align-items: center; justify-content: space-between;
    padding: 6px 12px; border-top: 1px solid var(--border);
    background: var(--bg-elev); font-size: 11px; color: var(--text-dim);
    flex-shrink: 0; gap: 8px;
  }

  /* Tooltip */
  #tooltip {
    position: fixed; z-index: 50; pointer-events: none;
    background: var(--bg-card); border: 1px solid var(--border);
    border-radius: 8px; padding: 8px 10px; box-shadow: var(--shadow);
    max-width: 320px; display: none; font-size: 12px;
  }
  #tooltip .tt-name { font-weight: 600; word-break: break-all; margin-bottom: 4px; }
  #tooltip .tt-grid {
    display: grid; grid-template-columns: auto auto; gap: 2px 12px;
    color: var(--text-dim); font-size: 11px;
  }

  /* Drop overlay */
  #dropOverlay {
    position: fixed; inset: 0; z-index: 100; display: none;
    background: rgba(11, 14, 20, 0.82); backdrop-filter: blur(4px);
    place-items: center;
  }
  #dropOverlay.show { display: grid; }
  .drop-box {
    border: 2px dashed var(--accent); border-radius: 16px;
    padding: 36px 48px; text-align: center; background: var(--bg-card);
  }
  .clickable-row { cursor: pointer; }
  .clickable-row:hover { background: var(--bg-hover); }
  .empty-state {
    padding: 36px 20px; text-align: center; color: var(--text-muted);
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="app">
  <header class="topbar">
    <div class="brand">
      <div class="logo"><div class="logo-inner"></div></div>
      <div>
        <div class="brand-title">ncdu-viz</div>
      </div>
      <div class="meta-pills" id="metaPills"></div>
    </div>
    <div class="controls">
      <div class="seg" title="Size metric">
        <button id="metricDsize" class="active" data-metric="dsize">Disk Usage</button>
        <button id="metricAsize" data-metric="asize">Apparent</button>
      </div>
      <button class="btn" id="themeBtn" title="Toggle theme">Theme</button>
      <label class="btn btn-primary" style="cursor:pointer;">
        Load JSON
        <input type="file" id="fileInput" accept=".json,application/json" style="display:none" />
      </label>
    </div>
  </header>

  <div class="subbar">
    <div class="nav-group">
      <button class="btn" id="btnBack" title="Back (Alt+Left)">←</button>
      <button class="btn" id="btnUp" title="Parent directory (Backspace)">↑ Up</button>
      <button class="btn" id="btnRoot" title="Scan root">/</button>
      <div class="breadcrumbs" id="breadcrumbs"></div>
    </div>
    <div class="kpis">
      <div class="kpi">
        <span class="kpi-val" id="kpiSize">—</span>
        <span class="kpi-lbl" id="kpiSizeLbl">Disk Size</span>
      </div>
      <div class="kpi">
        <span class="kpi-val" id="kpiShare">—</span>
        <span class="kpi-lbl">% of Root</span>
      </div>
      <div class="kpi">
        <span class="kpi-val" id="kpiFiles">—</span>
        <span class="kpi-lbl">Files</span>
      </div>
      <div class="kpi">
        <span class="kpi-val" id="kpiDirs">—</span>
        <span class="kpi-lbl">Dirs</span>
      </div>
    </div>
  </div>

  <main class="workspace">
    <section class="viz-pane">
      <div class="pane-tabs">
        <div class="tab-list">
          <button class="tab-btn active" data-tab="sunburst">Sunburst</button>
          <button class="tab-btn" data-tab="treemap">Treemap</button>
          <button class="tab-btn" data-tab="insights">Insights</button>
        </div>
        <span class="muted" id="vizHint" style="font-size:11px;">Click wedge to drill in · center to go up</span>
      </div>

      <div class="viz-body">
        <div class="sunburst-wrap" id="tabSunburst">
          <svg id="sunburstSvg" viewBox="-260 -260 520 520"></svg>
        </div>
        <div class="treemap-wrap hidden" id="tabTreemap">
          <canvas id="treemapCanvas"></canvas>
        </div>
        <div class="insights-wrap hidden" id="tabInsights"></div>
      </div>
    </section>

    <section class="browser-pane">
      <div class="searchbar">
        <div class="search-input-wrap">
          <input class="search-input" id="searchInput" placeholder="Search files/dirs (supports * glob, /path, press / to focus)" />
          <button class="search-clear" id="searchClear" title="Clear search">✕</button>
        </div>
        <select class="filter-sel" id="searchScope">
          <option value="subtree">In current folder</option>
          <option value="global">Entire scan</option>
        </select>
        <select class="filter-sel" id="searchType">
          <option value="all">All types</option>
          <option value="dir">Dirs only</option>
          <option value="file">Files only</option>
        </select>
        <select class="filter-sel" id="searchMinSize">
          <option value="0">Any size</option>
          <option value="1048576">&ge; 1 MB</option>
          <option value="10485760">&ge; 10 MB</option>
          <option value="104857600">&ge; 100 MB</option>
          <option value="1073741824">&ge; 1 GB</option>
        </select>
      </div>

      <div class="table-wrap" id="tableWrap">
        <table class="files">
          <thead>
            <tr>
              <th style="width:42%" data-sort="name">Name</th>
              <th style="width:19%" data-sort="dsize">Share</th>
              <th style="width:13%;text-align:right" data-sort="dsize">Disk Size</th>
              <th style="width:12%;text-align:right" data-sort="asize">Apparent</th>
              <th style="width:9%;text-align:right" data-sort="items">Items</th>
              <th style="width:5%"></th>
            </tr>
          </thead>
          <tbody id="fileTbody"></tbody>
        </table>
      </div>

      <div class="statusbar">
        <span id="statusLeft">Ready</span>
        <span class="muted">Keys: ↑/↓ select · Enter/→ open · Backspace/← up · / search</span>
      </div>
    </section>
  </main>
</div>

<div id="tooltip"></div>
<div id="dropOverlay">
  <div class="drop-box">
    <div style="font-size:18px;font-weight:700;margin-bottom:6px;">Drop ncdu JSON file to load</div>
    <div class="dim">Supports standard and truncated ncdu JSON exports</div>
  </div>
</div>

<script>
(() => {
  const PALETTE = [
    "#58a6ff", "#3fb950", "#d29922", "#f778ba", "#a371f7",
    "#39c5cf", "#ff7b72", "#79c0ff", "#56d364", "#e3b341",
    "#bc8cff", "#ffa657"
  ];
  const CAT_COLORS = {
    "Media": "#f778ba",
    "Archives & Packages": "#d29922",
    "Documents": "#3fb950",
    "Code & Config": "#58a6ff",
    "Data, Cache & Binaries": "#a371f7",
    "Other": "#8b9bb4"
  };

  const state = {
    info: null,
    currentId: 0,
    history: [],
    metric: "dsize",
    sort: "dsize",
    sortDir: "desc",
    tab: "sunburst",
    nodeData: null,
    searchActive: false,
    searchResults: null,
    selectedIndex: -1,
    hoveredId: null,
    treemapRects: [],
    insightsCache: null,
    insightsKey: ""
  };

  const $ = (id) => document.getElementById(id);
  const tbody = $("fileTbody");
  const tooltip = $("tooltip");

  function fmtBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const val = bytes / Math.pow(1024, i);
    return (i === 0 ? val.toFixed(0) : val >= 100 ? val.toFixed(1) : val.toFixed(2)) + " " + units[i];
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString();
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  async function api(url, opts) {
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  async function loadInfo() {
    state.info = await api("/api/info");
    renderMetaPills();
  }

  function renderMetaPills() {
    const m = state.info;
    if (!m) return;
    const pills = [];
    pills.push(\`<span class="pill" title="\${esc(m.sourceLabel)}">\${esc(m.fileName)}</span>\`);
    pills.push(\`<span class="pill">\${esc(m.progname)} \${esc(m.progver)}</span>\`);
    if (m.timestamp) {
      const d = new Date(m.timestamp * 1000);
      pills.push(\`<span class="pill">\${d.toLocaleDateString()}</span>\`);
    }
    pills.push(\`<span class="pill">\${fmtNum(m.totalNodes)} entries</span>\`);
    if (m.dupHlnkFiles > 0) {
      pills.push(\`<span class="pill" title="Deduplicated disk usage accounting for \${m.dupHlnkFiles} shared hardlinks">Unique disk: \${fmtBytes(m.uniqueDsize)}</span>\`);
    }
    if (m.truncated) {
      pills.push(\`<span class="pill warn" title="Input JSON ended mid-stream and was cleanly recovered">Recovered truncated scan</span>\`);
    }
    $("metaPills").innerHTML = pills.join("");
  }

  async function navigateTo(id, pushHistory = true, highlightChildId = null) {
    if (pushHistory && state.currentId !== id) {
      state.history.push(state.currentId);
    }
    state.currentId = id;
    state.selectedIndex = -1;
    state.pendingHighlightId = highlightChildId;
    state.hoveredId = null;
    if (state.searchActive) {
      // Clear search when navigating directly into a directory
      $("searchInput").value = "";
      $("searchClear").classList.remove("show");
      state.searchActive = false;
      state.searchResults = null;
    }
    await refreshCurrentNode();
  }

  async function refreshCurrentNode(offset = 0) {
    const q = new URLSearchParams({
      id: String(state.currentId),
      metric: state.metric,
      sort: state.sort,
      dir: state.sortDir,
      limit: "250",
      offset: String(offset),
    });
    const data = await api("/api/node?" + q.toString());
    if (offset > 0 && state.nodeData && state.nodeData.node.id === data.node.id) {
      data.children = state.nodeData.children.concat(data.children);
    }
    state.nodeData = data;
    if (state.pendingHighlightId != null) {
      const hiIdx = data.children.findIndex((c) => c.id === state.pendingHighlightId);
      if (hiIdx >= 0) state.selectedIndex = hiIdx;
      state.pendingHighlightId = null;
    }
    renderAll();
    if (state.tab === "insights") {
      await loadInsights();
    }
  }

  function renderAll() {
    if (!state.nodeData) return;
    const { node, breadcrumbs } = state.nodeData;
    const rootTotal = state.metric === "dsize" ? state.info.totalDsize : state.info.totalAsize;
    const curVal = state.metric === "dsize" ? node.dsize : node.asize;

    $("btnBack").disabled = state.history.length === 0;
    $("btnUp").disabled = node.parentId < 0;
    $("btnRoot").disabled = node.id === 0;

    $("breadcrumbs").innerHTML = breadcrumbs.map((b, idx) => {
      const isLast = idx === breadcrumbs.length - 1;
      return (idx > 0 ? \`<span class="crumb-sep">›</span>\` : "") +
        \`<button class="crumb \${isLast ? "current" : ""}" data-id="\${b.id}">\${esc(b.name)}</button>\`;
    }).join("");

    $("kpiSize").textContent = fmtBytes(curVal);
    $("kpiSizeLbl").textContent = state.metric === "dsize" ? "Disk Size" : "Apparent Size";
    $("kpiShare").textContent = rootTotal > 0 ? ((curVal / rootTotal) * 100).toFixed(1) + "%" : "—";
    $("kpiFiles").textContent = fmtNum(node.files);
    $("kpiDirs").textContent = fmtNum(node.dirs);

    renderTable();
    if (state.tab === "sunburst") renderSunburst();
    else if (state.tab === "treemap") renderTreemap();
  }

  function getRowFlagsBadges(item) {
    const out = [];
    if (item.flags & 1) out.push(\`<span class="badge excl">excl\${item.excluded ? ": " + esc(item.excluded) : ""}</span>\`);
    if (item.flags & 4) out.push(\`<span class="badge err">read err</span>\`);
    if (item.flags & 2) out.push(\`<span class="badge notreg">special</span>\`);
    if (item.flags & 8) out.push(\`<span class="badge hlnk">hlnk\${item.nlink ? "×" + item.nlink : ""}</span>\`);
    return out.join("");
  }

  function renderTable() {
    const list = state.searchActive ? (state.searchResults?.items || []) : (state.nodeData?.children || []);
    const parentVal = state.searchActive
      ? (state.metric === "dsize" ? state.nodeData.node.dsize : state.nodeData.node.asize)
      : (state.metric === "dsize" ? state.nodeData.node.dsize : state.nodeData.node.asize);

    if (list.length === 0) {
      tbody.innerHTML = \`<tr><td colspan="6" class="empty-state">\${state.searchActive ? "No matching entries found." : "Empty directory."}</td></tr>\`;
      $("statusLeft").textContent = state.searchActive ? "0 matches" : "0 items";
      return;
    }

    const rowsHtml = list.map((item, idx) => {
      const val = state.metric === "dsize" ? item.dsize : item.asize;
      const pct = parentVal > 0 ? Math.min(100, (val / parentVal) * 100) : 0;
      const color = item.isDir ? PALETTE[idx % PALETTE.length] : "#6e7f9c";
      const icon = item.isDir ? "📁" : (item.flags & 2 ? "🔗" : "📄");
      const itemsCount = item.isDir ? fmtNum(item.files + item.dirs) : "—";
      const subPathHtml = state.searchActive && item.path ? \`<div class="subpath">\${esc(item.path)}</div>\` : "";
      const selClass = idx === state.selectedIndex ? "selected" : "";

      return \`<tr data-id="\${item.id}" data-idx="\${idx}" data-isdir="\${item.isDir ? 1 : 0}" data-parent="\${item.parentId}" class="\${selClass}">
        <td>
          <div class="name-cell">
            <span>\${icon}</span>
            <div style="min-width:0;flex:1;">
              <div class="name-text" title="\${esc(item.name)}">\${esc(item.name)}</div>
              \${subPathHtml}
            </div>
            \${getRowFlagsBadges(item)}
          </div>
        </td>
        <td>
          <div class="pct-bar-wrap">
            <div class="pct-bar"><div class="pct-fill" style="width:\${pct.toFixed(2)}%;background:\${color}"></div></div>
            <span class="mono dim" style="width:44px;text-align:right;font-size:11px;">\${pct >= 0.1 || pct === 0 ? pct.toFixed(1) : "<0.1"}%</span>
          </div>
        </td>
        <td class="mono right">\${fmtBytes(item.dsize)}</td>
        <td class="mono right dim">\${fmtBytes(item.asize)}</td>
        <td class="mono right dim">\${itemsCount}</td>
        <td>
          <div class="row-actions">
            <button class="icon-btn copy-btn" data-id="\${item.id}" title="Copy path">📋</button>
          </div>
        </td>
      </tr>\`;
    }).join("");

    let loadMoreHtml = "";
    if (!state.searchActive && state.nodeData.totalChildren > list.length) {
      const rem = state.nodeData.totalChildren - list.length;
      loadMoreHtml = \`<tr><td colspan="6" style="text-align:center;padding:10px;">
        <button class="btn" id="loadMoreBtn">Load next 250 (\${fmtNum(rem)} remaining)</button>
      </td></tr>\`;
    }

    tbody.innerHTML = rowsHtml + loadMoreHtml;
    if (state.searchActive) {
      $("statusLeft").textContent = \`\${fmtNum(state.searchResults.totalMatches)} matches (showing \${list.length}) · \${fmtBytes(state.searchResults.totalMatchedBytes)}\`;
    } else {
      $("statusLeft").textContent = \`Showing \${list.length} of \${fmtNum(state.nodeData.totalChildren)} direct children\`;
    }
  }

  // -------------------- SUNBURST --------------------
  function renderSunburst() {
    const svg = $("sunburstSvg");
    const root = state.nodeData?.vizTree;
    if (!root || !root.children || root.children.length === 0) {
      svg.innerHTML = \`<text x="0" y="0" text-anchor="middle" fill="var(--text-muted)" font-size="13">No sized entries to visualize</text>\`;
      return;
    }

    const rInner = 62;
    const ringW = 46;
    const total = Math.max(root.size, 1);
    const paths = [];

    function arcPath(r0, r1, a0, a1) {
      const span = a1 - a0;
      if (span >= Math.PI * 2 - 0.0001) {
        // Full circle via two half-arcs
        return arcPath(r0, r1, a0, a0 + Math.PI) + " " + arcPath(r0, r1, a0 + Math.PI, a0 + Math.PI * 2 - 0.001);
      }
      const x0 = Math.cos(a0) * r0, y0 = Math.sin(a0) * r0;
      const x1 = Math.cos(a0) * r1, y1 = Math.sin(a0) * r1;
      const x2 = Math.cos(a1) * r1, y2 = Math.sin(a1) * r1;
      const x3 = Math.cos(a1) * r0, y3 = Math.sin(a1) * r0;
      const large = span > Math.PI ? 1 : 0;
      return \`M \${x0.toFixed(2)} \${y0.toFixed(2)} L \${x1.toFixed(2)} \${y1.toFixed(2)} A \${r1} \${r1} 0 \${large} 1 \${x2.toFixed(2)} \${y2.toFixed(2)} L \${x3.toFixed(2)} \${y3.toFixed(2)} A \${r0} \${r0} 0 \${large} 0 \${x0.toFixed(2)} \${y0.toFixed(2)} Z\`;
    }

    function walk(node, depth, a0, a1, baseColorIdx) {
      if (!node.children || node.children.length === 0) return;
      const sum = node.children.reduce((acc, c) => acc + Math.max(c.size, 0), 0);
      if (sum <= 0) return;

      let curAngle = a0;
      const r0 = rInner + (depth - 1) * ringW;
      const r1 = r0 + ringW - 1;

      node.children.forEach((child, idx) => {
        const val = Math.max(child.size, 0);
        if (val <= 0) return;
        const frac = val / sum;
        const span = (a1 - a0) * frac;
        const nextAngle = curAngle + span;
        if (span > 0.004) {
          const cIdx = depth === 1 ? idx : baseColorIdx;
          const color = child.isOther
            ? "#4b5568"
            : PALETTE[cIdx % PALETTE.length];
          const opacity = Math.max(0.45, 1 - (depth - 1) * 0.14);
          const pctParent = (frac * 100).toFixed(1);
          const pctRoot = ((val / total) * 100).toFixed(1);

          paths.push(
            \`<path class="sunburst-slice" data-id="\${child.id}" data-isdir="\${child.isDir ? 1 : 0}"
              data-name="\${esc(child.name)}" data-size="\${val}" data-dsize="\${child.dsize}" data-asize="\${child.asize}"
              data-pctp="\${pctParent}" data-pctr="\${pctRoot}" data-files="\${child.files}" data-dirs="\${child.dirs}"
              d="\${arcPath(r0, r1, curAngle, nextAngle)}" fill="\${color}" fill-opacity="\${opacity}"></path>\`
          );

          if (depth < 4 && child.children && span > 0.03) {
            walk(child, depth + 1, curAngle, nextAngle, cIdx);
          }
        }
        curAngle = nextAngle;
      });
    }

    walk(root, 1, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2, 0);

    const centerLabel = root.name.length > 14 ? root.name.slice(0, 13) + "…" : root.name;
    svg.innerHTML = paths.join("") + \`
      <g class="sunburst-center" id="sunburstCenter">
        <circle cx="0" cy="0" r="\${rInner - 3}" fill="var(--bg-card)" stroke="var(--border)" stroke-width="1.5" />
        <text x="0" y="-6" text-anchor="middle" fill="var(--text)" font-size="11" font-weight="700">\${esc(centerLabel)}</text>
        <text x="0" y="11" text-anchor="middle" fill="var(--accent)" font-size="12" font-family="var(--mono)" font-weight="700">\${fmtBytes(root.size)}</text>
        <text x="0" y="26" text-anchor="middle" fill="var(--text-muted)" font-size="9">\${state.nodeData.node.parentId >= 0 ? "↑ click to go up" : "root"}</text>
      </g>\`;
  }

  // -------------------- TREEMAP --------------------
  function squarify(children, x, y, w, h) {
    const rects = [];
    const items = children.filter((c) => c.size > 0);
    if (items.length === 0 || w <= 1 || h <= 1) return rects;

    let total = items.reduce((s, c) => s + c.size, 0);
    let rx = x, ry = y, rw = w, rh = h;
    let i = 0;

    while (i < items.length) {
      const horizontal = rw >= rh;
      let row = [];
      let rowSum = 0;
      let bestWorst = Infinity;

      while (i < items.length) {
        const next = items[i];
        const newSum = rowSum + next.size;
        const areaTotal = rw * rh;
        const rowLen = (newSum / total) * (horizontal ? rw : rh);
        let worst = 0;
        const candidate = [...row, next];
        for (const item of candidate) {
          const itemArea = (item.size / total) * areaTotal;
          const itemThick = rowLen > 0 ? itemArea / rowLen : 0;
          if (itemThick <= 0 || rowLen <= 0) continue;
          const ratio = Math.max(rowLen / itemThick, itemThick / rowLen);
          if (ratio > worst) worst = ratio;
        }
        if (row.length === 0 || worst <= bestWorst) {
          row.push(next);
          rowSum = newSum;
          bestWorst = worst;
          i++;
        } else {
          break;
        }
      }

      const frac = rowSum / total;
      if (horizontal) {
        const colW = rw * frac;
        let cy = ry;
        for (const item of row) {
          const ih = rh * (item.size / rowSum);
          rects.push({ item, x: rx, y: cy, w: colW, h: ih });
          cy += ih;
        }
        rx += colW;
        rw -= colW;
      } else {
        const rowH = rh * frac;
        let cx = rx;
        for (const item of row) {
          const iw = rw * (item.size / rowSum);
          rects.push({ item, x: cx, y: ry, w: iw, h: rowH });
          cx += iw;
        }
        ry += rowH;
        rh -= rowH;
      }
      total -= rowSum;
    }
    return rects;
  }

  function renderTreemap() {
    const canvas = $("treemapCanvas");
    const wrap = $("tabTreemap");
    const root = state.nodeData?.vizTree;
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(200, Math.floor(rect.width - 20));
    const h = Math.max(200, Math.floor(rect.height - 20));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = w + "px";
    canvas.style.height = h + "px";

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    state.treemapRects = [];
    if (!root || !root.children || root.children.length === 0) {
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--text-muted");
      ctx.font = "13px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("No sized entries to visualize", w / 2, h / 2);
      return;
    }

    const topRects = squarify(root.children, 0, 0, w, h);
    const bgColor = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();

    topRects.forEach((r, idx) => {
      const color = r.item.isOther ? "#4b5568" : PALETTE[idx % PALETTE.length];
      drawTreemapNode(ctx, r, color, 1, bgColor);
    });
  }

  function drawTreemapNode(ctx, r, color, depth, bgColor) {
    const pad = depth === 1 ? 1.5 : 1;
    const x = r.x + pad;
    const y = r.y + pad;
    const w = r.w - pad * 2;
    const h = r.h - pad * 2;
    if (w < 2 || h < 2) return;

    const isHi = state.hoveredId === r.item.id && r.item.id > 0;
    ctx.save();
    ctx.fillStyle = color;
    ctx.globalAlpha = depth === 1 ? 0.24 : 0.78;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;

    ctx.strokeStyle = isHi ? "#ffffff" : bgColor;
    ctx.lineWidth = isHi ? 2 : 1;
    ctx.strokeRect(x, y, w, h);

    const hasSub = depth === 1 && r.item.children && r.item.children.length > 0 && w > 54 && h > 44;
    const headerH = hasSub ? 18 : 0;

    if (w > 44 && h > 20) {
      ctx.beginPath();
      ctx.rect(x + 3, y + 2, w - 6, h - 4);
      ctx.clip();
      ctx.fillStyle = "#ffffff";
      ctx.font = depth === 1 ? "600 11px sans-serif" : "500 10px sans-serif";
      const label = r.item.name + (w > 110 && !hasSub ? " · " + fmtBytes(r.item.size) : "");
      ctx.fillText(label, x + 5, y + 13);
      if (!hasSub && h > 34 && w > 56) {
        ctx.fillStyle = "rgba(255,255,255,0.82)";
        ctx.font = "10px monospace";
        ctx.fillText(fmtBytes(r.item.size), x + 5, y + 26);
      }
    }
    ctx.restore();

    if (hasSub) {
      const subRects = squarify(r.item.children, x + 2, y + headerH, w - 4, h - headerH - 2);
      for (const sr of subRects) {
        drawTreemapNode(ctx, sr, sr.item.isOther ? "#4b5568" : color, depth + 1, bgColor);
      }
      // Keep parent clickable on header bar
      state.treemapRects.push({ ...r, x, y, w, h: headerH });
    } else {
      state.treemapRects.push({ ...r, x, y, w, h });
    }
  }

  // -------------------- INSIGHTS --------------------
  async function loadInsights() {
    const key = \`\${state.currentId}:\${state.metric}\`;
    const wrap = $("tabInsights");
    if (state.insightsKey !== key) {
      wrap.innerHTML = \`<div class="empty-state">Analyzing subtree…</div>\`;
      state.insightsCache = await api(\`/api/insights?id=\${state.currentId}&metric=\${state.metric}\`);
      state.insightsKey = key;
    }
    renderInsights();
  }

  function renderInsights() {
    const d = state.insightsCache;
    if (!d) return;
    const total = Math.max(d.rootSize, 1);

    const catHtml = d.categories.map((c) => {
      const pct = (c.size / total) * 100;
      const col = CAT_COLORS[c.category] || "#8b9bb4";
      return \`<div class="bar-row">
        <span title="\${esc(c.category)}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">\${esc(c.category)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:\${Math.min(100, pct).toFixed(1)}%;background:\${col}"></div></div>
        <span class="mono right">\${fmtBytes(c.size)}</span>
        <span class="mono right dim">\${pct.toFixed(1)}%</span>
      </div>\`;
    }).join("");

    const extHtml = d.extensions.slice(0, 12).map((e, i) => {
      const pct = (e.size / total) * 100;
      const col = CAT_COLORS[e.category] || PALETTE[i % PALETTE.length];
      return \`<div class="bar-row">
        <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">\${e.ext === "(no ext)" ? "(no ext)" : "." + esc(e.ext)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:\${Math.min(100, pct).toFixed(1)}%;background:\${col}"></div></div>
        <span class="mono right">\${fmtBytes(e.size)}</span>
        <span class="mono right dim">\${fmtNum(e.count)}</span>
      </div>\`;
    }).join("");

    const maxHistCount = Math.max(1, ...d.histogram.map((b) => b.count));
    const histHtml = d.histogram.map((b) => {
      const w = (b.count / maxHistCount) * 100;
      return \`<div class="bar-row">
        <span>\${b.label}</span>
        <div class="bar-track"><div class="bar-fill" style="width:\${w.toFixed(1)}%;background:var(--accent)"></div></div>
        <span class="mono right">\${fmtNum(b.count)}</span>
        <span class="mono right dim">\${fmtBytes(b.size)}</span>
      </div>\`;
    }).join("");

    const topFilesHtml = d.topFiles.map((f) => {
      const sz = state.metric === "dsize" ? f.dsize : f.asize;
      return \`<div class="clickable-row" data-jump-parent="\${f.parentId}" data-jump-id="\${f.id}" style="display:flex;justify-content:space-between;gap:8px;padding:5px 6px;border-radius:6px;">
        <div style="min-width:0;flex:1;">
          <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;">\${esc(f.name)}</div>
          <div class="subpath">\${esc(f.path)}</div>
        </div>
        <div class="mono" style="flex-shrink:0;font-weight:600;">\${fmtBytes(sz)}</div>
      </div>\`;
    }).join("") || \`<div class="dim">No files in subtree</div>\`;

    const flaggedHtml = d.flagged.length === 0 ? \`<div class="dim">None in this subtree</div>\` :
      d.flagged.slice(0, 40).map((f) => \`
        <div class="clickable-row" data-jump-parent="\${f.isDir ? f.id : f.parentId}" style="display:flex;justify-content:space-between;gap:8px;padding:4px 6px;border-radius:6px;font-size:12px;">
          <span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="\${esc(f.path)}">\${esc(f.path)}</span>
          <span style="flex-shrink:0;">\${getRowFlagsBadges(f)}</span>
        </div>
      \`).join("");

    $("tabInsights").innerHTML = \`
      <div class="card"><h3>File Categories <span>Size & Share</span></h3>\${catHtml || '<div class="dim">No files</div>'}</div>
      <div class="card"><h3>Top Extensions <span>Size & Count</span></h3>\${extHtml || '<div class="dim">No files</div>'}</div>
      <div class="card"><h3>File Size Distribution <span>Files & Total</span></h3>\${histHtml}</div>
      <div class="card"><h3>Top 25 Largest Files <span>Click to open parent</span></h3>\${topFilesHtml}</div>
      <div class="card"><h3>Special / Flagged Entries (\${d.flagged.length}\${d.flagged.length >= 150 ? "+" : ""})</h3>\${flaggedHtml}</div>
    \`;
  }

  // -------------------- SEARCH --------------------
  let searchTimer = null;
  async function runSearch() {
    const q = $("searchInput").value;
    const type = $("searchType").value;
    const minSize = $("searchMinSize").value;
    const scope = $("searchScope").value;
    const hasQuery = q.trim().length > 0 || type !== "all" || minSize !== "0";

    $("searchClear").classList.toggle("show", q.length > 0);
    if (!hasQuery) {
      state.searchActive = false;
      state.searchResults = null;
      renderTable();
      return;
    }

    const rootId = scope === "global" ? 0 : state.currentId;
    const params = new URLSearchParams({
      q, root: String(rootId), type, minSize, metric: state.metric, limit: "150"
    });
    state.searchActive = true;
    state.searchResults = await api("/api/search?" + params.toString());
    state.selectedIndex = -1;
    renderTable();
  }

  // -------------------- TOOLTIP --------------------
  function showTooltip(e, html) {
    tooltip.innerHTML = html;
    tooltip.style.display = "block";
    moveTooltip(e);
  }
  function moveTooltip(e) {
    const pad = 14;
    const tw = tooltip.offsetWidth;
    const th = tooltip.offsetHeight;
    let x = e.clientX + pad;
    let y = e.clientY + pad;
    if (x + tw > window.innerWidth - 8) x = e.clientX - tw - pad;
    if (y + th > window.innerHeight - 8) y = e.clientY - th - pad;
    tooltip.style.left = x + "px";
    tooltip.style.top = y + "px";
  }
  function hideTooltip() {
    tooltip.style.display = "none";
  }

  // -------------------- EVENTS --------------------
  $("breadcrumbs").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-id]");
    if (btn) navigateTo(Number(btn.dataset.id));
  });

  $("btnBack").addEventListener("click", () => {
    if (state.history.length > 0) {
      const prev = state.history.pop();
      navigateTo(prev, false);
    }
  });
  $("btnUp").addEventListener("click", () => {
    if (state.nodeData && state.nodeData.node.parentId >= 0) {
      navigateTo(state.nodeData.node.parentId);
    }
  });
  $("btnRoot").addEventListener("click", () => navigateTo(0));

  document.querySelectorAll("[data-metric]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.metric = btn.dataset.metric;
      if (state.sort === "dsize" || state.sort === "asize") state.sort = state.metric;
      document.querySelectorAll("[data-metric]").forEach((b) => b.classList.toggle("active", b === btn));
      state.insightsKey = "";
      if (state.searchActive) runSearch();
      refreshCurrentNode();
    });
  });

  $("themeBtn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    document.documentElement.setAttribute("data-theme", cur === "dark" ? "light" : "dark");
    if (state.tab === "treemap") renderTreemap();
  });

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.tab = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      $("tabSunburst").classList.toggle("hidden", state.tab !== "sunburst");
      $("tabTreemap").classList.toggle("hidden", state.tab !== "treemap");
      $("tabInsights").classList.toggle("hidden", state.tab !== "insights");
      $("vizHint").textContent =
        state.tab === "sunburst" ? "Click wedge to drill in · center to go up" :
        state.tab === "treemap" ? "Click tile to open folder" :
        "Subtree breakdown";
      if (state.tab === "sunburst") renderSunburst();
      else if (state.tab === "treemap") renderTreemap();
      else await loadInsights();
    });
  });

  // Table sorting
  document.querySelectorAll("table.files thead th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const f = th.dataset.sort;
      if (state.sort === f) state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
      else {
        state.sort = f;
        state.sortDir = f === "name" ? "asc" : "desc";
      }
      refreshCurrentNode();
    });
  });

  // Table row click / copy / load more
  tbody.addEventListener("click", async (e) => {
    const loadMore = e.target.closest("#loadMoreBtn");
    if (loadMore) {
      await refreshCurrentNode(state.nodeData.children.length);
      return;
    }
    const copyBtn = e.target.closest(".copy-btn");
    if (copyBtn) {
      e.stopPropagation();
      const res = await api(\`/api/path?id=\${copyBtn.dataset.id}\`);
      await navigator.clipboard.writeText(res.path);
      copyBtn.textContent = "✓";
      setTimeout(() => (copyBtn.textContent = "📋"), 900);
      return;
    }
    const tr = e.target.closest("tr[data-id]");
    if (!tr) return;
    const id = Number(tr.dataset.id);
    const isDir = tr.dataset.isdir === "1";
    const parentId = Number(tr.dataset.parent);
    if (isDir) {
      navigateTo(id);
    } else if (state.searchActive && parentId >= 0) {
      navigateTo(parentId, true, id);
    } else {
      state.selectedIndex = Number(tr.dataset.idx);
      renderTable();
    }
  });

  tbody.addEventListener("mouseover", (e) => {
    const tr = e.target.closest("tr[data-id]");
    const id = tr ? Number(tr.dataset.id) : null;
    if (id !== state.hoveredId) {
      state.hoveredId = id;
      if (state.tab === "sunburst") {
        document.querySelectorAll(".sunburst-slice.hi").forEach((el) => el.classList.remove("hi"));
        if (id) {
          const match = document.querySelector(\`.sunburst-slice[data-id="\${id}"]\`);
          if (match) match.classList.add("hi");
        }
      } else if (state.tab === "treemap") {
        renderTreemap();
      }
    }
  });

  // Sunburst interactions
  $("sunburstSvg").addEventListener("mousemove", (e) => {
    const slice = e.target.closest(".sunburst-slice");
    if (!slice) { hideTooltip(); return; }
    const d = slice.dataset;
    showTooltip(e, \`
      <div class="tt-name">\${d.isdir === "1" ? "📁 " : "📄 "}\${esc(d.name)}</div>
      <div class="tt-grid">
        <span>Disk Size:</span><span class="mono">\${fmtBytes(Number(d.dsize))}</span>
        <span>Apparent:</span><span class="mono">\${fmtBytes(Number(d.asize))}</span>
        <span>Share (parent/cur):</span><span class="mono">\${d.pctp}% / \${d.pctr}%</span>
        <span>Items:</span><span class="mono">\${fmtNum(d.files)} files, \${fmtNum(d.dirs)} dirs</span>
      </div>
    \`);
  });
  $("sunburstSvg").addEventListener("mouseleave", hideTooltip);
  $("sunburstSvg").addEventListener("click", (e) => {
    if (e.target.closest("#sunburstCenter")) {
      if (state.nodeData && state.nodeData.node.parentId >= 0) {
        navigateTo(state.nodeData.node.parentId);
      }
      return;
    }
    const slice = e.target.closest(".sunburst-slice");
    if (!slice) return;
    const id = Number(slice.dataset.id);
    if (id > 0 && slice.dataset.isdir === "1") {
      hideTooltip();
      navigateTo(id);
    }
  });

  // Treemap interactions
  function findTreemapHit(e) {
    const canvas = $("treemapCanvas");
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    for (let i = state.treemapRects.length - 1; i >= 0; i--) {
      const r = state.treemapRects[i];
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r;
    }
    return null;
  }
  $("treemapCanvas").addEventListener("mousemove", (e) => {
    const hit = findTreemapHit(e);
    if (!hit) {
      hideTooltip();
      if (state.hoveredId !== null) { state.hoveredId = null; renderTreemap(); }
      return;
    }
    const it = hit.item;
    if (state.hoveredId !== it.id) { state.hoveredId = it.id; renderTreemap(); }
    const rootSize = Math.max(state.nodeData.vizTree.size, 1);
    showTooltip(e, \`
      <div class="tt-name">\${it.isDir ? "📁 " : "📄 "}\${esc(it.name)}</div>
      <div class="tt-grid">
        <span>Disk Size:</span><span class="mono">\${fmtBytes(it.dsize)}</span>
        <span>Apparent:</span><span class="mono">\${fmtBytes(it.asize)}</span>
        <span>Share:</span><span class="mono">\${((it.size / rootSize) * 100).toFixed(2)}%</span>
        <span>Items:</span><span class="mono">\${fmtNum(it.files)} files, \${fmtNum(it.dirs)} dirs</span>
      </div>
    \`);
  });
  $("treemapCanvas").addEventListener("mouseleave", () => {
    hideTooltip();
    if (state.hoveredId !== null) { state.hoveredId = null; renderTreemap(); }
  });
  $("treemapCanvas").addEventListener("click", (e) => {
    const hit = findTreemapHit(e);
    if (hit && hit.item.id > 0 && hit.item.isDir) {
      hideTooltip();
      navigateTo(hit.item.id);
    }
  });

  // Insights jump-to-parent
  $("tabInsights").addEventListener("click", (e) => {
    const row = e.target.closest("[data-jump-parent]");
    if (!row) return;
    const pid = Number(row.dataset.jumpParent);
    const jid = row.dataset.jumpId ? Number(row.dataset.jumpId) : null;
    if (pid >= 0) navigateTo(pid, true, jid);
  });

  // Search events
  $("searchInput").addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 140);
  });
  $("searchClear").addEventListener("click", () => {
    $("searchInput").value = "";
    runSearch();
    $("searchInput").focus();
  });
  $("searchScope").addEventListener("change", runSearch);
  $("searchType").addEventListener("change", runSearch);
  $("searchMinSize").addEventListener("change", runSearch);

  // Keyboard navigation (ncdu style)
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") {
      if (e.key === "Escape") { e.target.blur(); }
      return;
    }
    const list = state.searchActive ? (state.searchResults?.items || []) : (state.nodeData?.children || []);
    if (e.key === "/") {
      e.preventDefault();
      $("searchInput").focus();
    } else if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      if (list.length === 0) return;
      state.selectedIndex = Math.min(list.length - 1, state.selectedIndex + 1);
      renderTable();
      tbody.children[state.selectedIndex]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      if (list.length === 0) return;
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      renderTable();
      tbody.children[state.selectedIndex]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" || e.key === "ArrowRight" || e.key === "l") {
      if (state.selectedIndex >= 0 && list[state.selectedIndex]) {
        const item = list[state.selectedIndex];
        if (item.isDir) navigateTo(item.id);
      }
    } else if (e.key === "Backspace" || e.key === "ArrowLeft" || e.key === "h") {
      e.preventDefault();
      if (state.nodeData && state.nodeData.node.parentId >= 0) {
        navigateTo(state.nodeData.node.parentId);
      }
    }
  });

  // Upload / Drag & Drop JSON
  async function uploadFile(file) {
    if (!file) return;
    $("statusLeft").textContent = \`Loading \${file.name}...\`;
    const text = await file.text();
    await fetch("/api/load?name=" + encodeURIComponent(file.name), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
    }).then(async (r) => {
      if (!r.ok) throw new Error(await r.text());
    });
    state.history = [];
    state.insightsKey = "";
    await loadInfo();
    await navigateTo(0, false);
  }

  $("fileInput").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) uploadFile(file).catch((err) => alert("Failed to load JSON: " + err.message));
  });

  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    e.preventDefault();
    dragDepth++;
    $("dropOverlay").classList.add("show");
  });
  window.addEventListener("dragleave", () => {
    dragDepth--;
    if (dragDepth <= 0) { dragDepth = 0; $("dropOverlay").classList.remove("show"); }
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    $("dropOverlay").classList.remove("show");
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadFile(file).catch((err) => alert("Failed to load JSON: " + err.message));
  });

  window.addEventListener("resize", () => {
    if (state.tab === "treemap") renderTreemap();
  });

  // Boot
  (async () => {
    await loadInfo();
    await navigateTo(0, false);
  })();
})();
</script>
</body>
</html>
`;

// ---------------------------------------------------------------------------
// CLI + Server
// ---------------------------------------------------------------------------
function printHelp() {
  console.log(`ncdu-viz — Single self-contained Deno browser & visualizer for ncdu JSON exports

USAGE:
  deno run --allow-read --allow-net ncdu_viz.ts [scan.json] [OPTIONS]

OPTIONS:
  --port <port>   Port to listen on (default: 8787, falls back to random if busy)
  --open          Auto-open browser (requires --allow-run)
  --no-open       Do not open browser automatically
  -h, --help      Show this help message
`);
}

function parseArgs(args: string[]) {
  let filePath: string | null = null;
  let port = 8787;
  let explicitPort = false;
  let shouldOpen = false;
  let noOpen = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      printHelp();
      Deno.exit(0);
    } else if (a === "--port" && i + 1 < args.length) {
      port = Number(args[++i]);
      explicitPort = true;
    } else if (a.startsWith("--port=")) {
      port = Number(a.slice(7));
      explicitPort = true;
    } else if (a === "--open") {
      shouldOpen = true;
    } else if (a === "--no-open") {
      noOpen = true;
    } else if (!a.startsWith("-")) {
      filePath = a;
    }
  }

  return { filePath, port, explicitPort, shouldOpen: shouldOpen && !noOpen };
}

async function tryOpenBrowser(url: string) {
  const perm = await Deno.permissions.query({ name: "run" });
  if (perm.state !== "granted") return;
  const cmd = Deno.build.os === "darwin"
    ? "open"
    : Deno.build.os === "windows"
    ? "cmd"
    : "xdg-open";
  const args = Deno.build.os === "windows" ? ["/c", "start", "", url] : [url];
  try {
    new Deno.Command(cmd, { args, stdout: "null", stderr: "null" }).spawn();
  } catch {
    // Ignore if desktop launcher unavailable
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function createHandler(initialIndex: NcduIndex) {
  let index = initialIndex;

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "/index.html") {
      return new Response(INDEX_HTML, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (path === "/api/info") {
      const fileName = index.meta.sourceLabel.split(/[\\/]/).pop() || index.meta.sourceLabel;
      return jsonResponse({
        ...index.meta,
        fileName,
        rootName: index.name[0],
        totalNodes: index.count,
        totalDirs: index.dirCount[0] + 1,
        totalFiles: index.fileCount[0],
        totalDsize: index.dsize[0],
        totalAsize: index.asize[0],
        uniqueDsize: index.uniqueDsize,
        dupHlnkFiles: index.dupHlnkFiles,
        dupHlnkBytes: index.dupHlnkBytes,
      });
    }

    if (path === "/api/node") {
      const id = Math.max(0, Math.min(index.count - 1, Number(url.searchParams.get("id") ?? 0) || 0));
      const metric = (url.searchParams.get("metric") === "asize" ? "asize" : "dsize") as Metric;
      const sortParam = url.searchParams.get("sort");
      const sort: SortField =
        sortParam === "asize" || sortParam === "name" || sortParam === "items" ? sortParam : "dsize";
      const dir = url.searchParams.get("dir") === "asc" ? "asc" : "desc";
      const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get("limit") ?? 250) || 250));
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);

      const sorted = index.getChildrenSorted(id, sort, dir);
      const end = Math.min(sorted.length, offset + limit);
      const children = [];
      for (let i = offset; i < end; i++) {
        children.push(index.serializeItem(sorted[i]));
      }

      return jsonResponse({
        node: index.serializeItem(id),
        path: index.getPath(id),
        breadcrumbs: index.getBreadcrumbs(id),
        totalChildren: sorted.length,
        children,
        vizTree: offset === 0 ? index.buildVizTree(id, metric, 4) : null,
      });
    }

    if (path === "/api/path") {
      const id = Math.max(0, Math.min(index.count - 1, Number(url.searchParams.get("id") ?? 0) || 0));
      return jsonResponse({ id, path: index.getPath(id) });
    }

    if (path === "/api/search") {
      const query = url.searchParams.get("q") ?? "";
      const rootId = Math.max(0, Math.min(index.count - 1, Number(url.searchParams.get("root") ?? 0) || 0));
      const typeParam = url.searchParams.get("type");
      const type = typeParam === "file" || typeParam === "dir" ? typeParam : "all";
      const minSize = Math.max(0, Number(url.searchParams.get("minSize") ?? 0) || 0);
      const ext = url.searchParams.get("ext") ?? "";
      const metric = (url.searchParams.get("metric") === "asize" ? "asize" : "dsize") as Metric;
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 150) || 150));

      return jsonResponse(index.search({ query, rootId, type, minSize, ext, metric, limit }));
    }

    if (path === "/api/insights") {
      const id = Math.max(0, Math.min(index.count - 1, Number(url.searchParams.get("id") ?? 0) || 0));
      const metric = (url.searchParams.get("metric") === "asize" ? "asize" : "dsize") as Metric;
      return jsonResponse(index.getInsights(id, metric));
    }

    if (path === "/api/load" && req.method === "POST") {
      try {
        const label = url.searchParams.get("name") || "uploaded-scan.json";
        const body = await req.text();
        index = NcduIndex.fromJsonText(body, label);
        return jsonResponse({ ok: true, count: index.count, truncated: index.meta.truncated });
      } catch (err) {
        return new Response(err instanceof Error ? err.message : String(err), { status: 400 });
      }
    }

    return new Response("Not Found", { status: 404 });
  };
}

async function main() {
  const opts = parseArgs(Deno.args);
  const targetPath = opts.filePath ?? "scan.json";
  let index: NcduIndex;

  try {
    console.log(`Loading ${targetPath}...`);
    const rawText = await Deno.readTextFile(targetPath);
    index = NcduIndex.fromJsonText(rawText, targetPath);
    console.log(
      `Indexed ${index.count.toLocaleString()} entries (${index.dirCount[0].toLocaleString()} dirs, ${index.fileCount[0].toLocaleString()} files) ` +
        `in ${index.meta.parseMs + index.meta.indexMs}ms` +
        (index.meta.truncated ? " [truncated JSON recovered]" : ""),
    );
  } catch (err) {
    if (opts.filePath !== null || !(err instanceof Deno.errors.NotFound)) {
      throw err;
    }
    console.log("No scan.json found in current directory; starting empty (drop a JSON file in the browser).");
    index = NcduIndex.fromJsonText(
      JSON.stringify([1, 2, { progname: "ncdu", progver: "empty" }, [{ name: "(drop an ncdu JSON file)" }]]),
      "no-file-loaded",
    );
  }

  const handler = createHandler(index);

  let server: Deno.HttpServer<Deno.NetAddr>;
  try {
    server = Deno.serve({ port: opts.port, hostname: "127.0.0.1", onListen: () => {} }, handler);
  } catch (err) {
    if (opts.explicitPort) throw err;
    server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, handler);
  }

  const addr = server.addr;
  const url = `http://127.0.0.1:${addr.port}`;
  console.log(`ncdu-viz listening on ${url}`);
  if (opts.shouldOpen) {
    await tryOpenBrowser(url);
  }

  await server.finished;
}

if (import.meta.main) {
  await main();
}
