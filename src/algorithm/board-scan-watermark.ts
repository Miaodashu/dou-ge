import { paletteOklab } from "./color";
import type { CellFeature } from "./board-scan-types";
import { cellTouchesNormalizedRegions } from "./board-scan-shared";
import { labDist } from "./board-scan-lighting";

export function classifyWatermarkOccupancy(
  occupied: Uint8Array,
  w: number,
  h: number,
  regions: readonly (readonly [number, number, number, number])[],
): Uint8Array {
  const n = w * h;
  const wmMask = new Uint8Array(n);
  let anyWm = false;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      if (cellTouchesNormalizedRegions(i, j, w, h, regions)) {
        wmMask[j * w + i] = 1;
        anyWm = true;
      }
    }
  }
  if (!anyWm) return wmMask;

  const visited = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (!wmMask[start] || visited[start]) continue;
    const comp: number[] = [];
    const q: number[] = [start];
    visited[start] = 1;
    for (let head = 0; head < q.length; head++) {
      const cur = q[head];
      comp.push(cur);
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      const nbs = [
        cx > 0 ? cur - 1 : -1,
        cx + 1 < w ? cur + 1 : -1,
        cy > 0 ? cur - w : -1,
        cy + 1 < h ? cur + w : -1,
      ];
      for (const nb of nbs) {
        if (nb >= 0 && wmMask[nb] && !visited[nb]) {
          visited[nb] = 1;
          q.push(nb);
        }
      }
    }

    const perimSet = new Set<number>();
    for (const idx of comp) {
      const cx = idx % w;
      const cy = Math.floor(idx / w);
      for (let dy = -2; dy <= 2; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const nb = ny * w + nx;
          if (!wmMask[nb]) perimSet.add(nb);
        }
      }
    }
    if (!perimSet.size) continue;
    let occPerim = 0;
    for (const nb of perimSet) {
      if (occupied[nb]) occPerim++;
    }
    const occRatio = occPerim / perimSet.size;
    if (occRatio < 0.18) {
      for (const idx of comp) occupied[idx] = 0;
    } else if (occRatio >= 0.82) {
      for (const idx of comp) occupied[idx] = 1;
    } else {
      const compSet = new Set<number>(comp);
      const assigned = new Int8Array(n).fill(-1);
      const bfs: number[] = [];
      for (const idx of comp) {
        const cx = idx % w;
        const cy = Math.floor(idx / w);
        let adjOcc = 0;
        let adjEmpty = 0;
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const nb = ny * w + nx;
          if (!wmMask[nb]) {
            if (occupied[nb]) adjOcc++;
            else adjEmpty++;
          }
        }
        if (adjOcc > 0 || adjEmpty > 0) {
          assigned[idx] = adjOcc >= adjEmpty ? 1 : 0;
          bfs.push(idx);
        }
      }
      for (let head = 0; head < bfs.length; head++) {
        const cur = bfs[head];
        const cx = cur % w;
        const cy = Math.floor(cur / w);
        for (const [dx, dy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
          const nb = ny * w + nx;
          if (compSet.has(nb) && assigned[nb] < 0) {
            assigned[nb] = assigned[cur];
            bfs.push(nb);
          }
        }
      }
      for (const idx of comp) {
        if (assigned[idx] >= 0) occupied[idx] = assigned[idx];
      }
    }
  }
  return wmMask;
}

export function smoothPaletteGrid(
  grid: number[],
  occupied: Uint8Array,
  corrected: readonly [number, number, number][],
  features: readonly CellFeature[],
  w: number,
  h: number,
  protectedCells: Set<number>,
): void {
  const prev = grid.slice();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!occupied[i] || prev[i] < 0 || protectedCells.has(i)) continue;
      const c0 = prev[i];
      const counts = new Map<number, number>();
      let occNeighbors = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const nb = ny * w + nx;
          if (!occupied[nb] || prev[nb] < 0) continue;
          occNeighbors++;
          counts.set(prev[nb], (counts.get(prev[nb]) ?? 0) + 1);
        }
      }
      if (occNeighbors < 3) continue;
      let cMaj = -1;
      let majCount = 0;
      for (const [cid, cnt] of counts) {
        if (cnt > majCount) {
          majCount = cnt;
          cMaj = cid;
        }
      }
      if (cMaj < 0 || cMaj === c0) continue;
      const needed = occNeighbors <= 5 ? 3 : 4;
      if (majCount < needed) continue;
      if (features[i].holeEvidence) {
        let similar = 0;
        for (let r = Math.max(y - 1, 0); r <= Math.min(h - 1, y + 1); r++)
          for (let c = Math.max(x - 1, 0); c <= Math.min(w - 1, x + 1); c++) {
            const j = r * w + c;
            if (prev[j] === cMaj && labDist(corrected[i], corrected[j]) < 0.035)
              similar++;
          }
        if (similar < 2 || majCount * 2 <= occNeighbors || counts.has(c0))
          continue;
      }
      const pMaj = paletteOklab[cMaj];
      const p0 = paletteOklab[c0];
      if (!pMaj || !p0) continue;
      const lab = corrected[i];
      const dMaj = labDist(lab, pMaj);
      const d0 = labDist(lab, p0);
      const chromaDiff = Math.hypot(lab[1] - pMaj[1], lab[2] - pMaj[2]);
      const lDiff = Math.abs(lab[0] - pMaj[0]);
      if (features[i].holeEvidence && dMaj > d0 + 0.008) continue;
      if (
        chromaDiff < 0.055 &&
        lDiff < 0.16 &&
        (dMaj - d0 < 0.034 || features[i].wallVar > 0.006)
      ) {
        grid[i] = cMaj;
      }
    }
  }
}

export function inpaintForegroundWatermarks(
  grid: number[],
  occupied: Uint8Array,
  corrected: readonly [number, number, number][],
  features: readonly CellFeature[],
  distances: Float64Array,
  w: number,
  h: number,
  wmMask: Uint8Array,
  protectedCells: Set<number>,
): number[] {
  const n = w * h;
  const inpainted: number[] = [];
  const visited = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (!wmMask[start] || !occupied[start] || visited[start]) continue;
    const comp: number[] = [];
    const q: number[] = [start];
    visited[start] = 1;
    for (let head = 0; head < q.length; head++) {
      const cur = q[head];
      comp.push(cur);
      const cx = cur % w;
      const cy = Math.floor(cur / w);
      for (const [dx, dy] of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        const nb = ny * w + nx;
        if (wmMask[nb] && occupied[nb] && !visited[nb]) {
          visited[nb] = 1;
          q.push(nb);
        }
      }
    }

    const perimCells: number[] = [];
    const perimSet = new Set<number>();
    for (const idx of comp) {
      const cx = idx % w;
      const cy = Math.floor(idx / w);
      for (let dy = -2; dy <= 2; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const nb = ny * w + nx;
          if (!wmMask[nb] && occupied[nb] && grid[nb] >= 0 && !perimSet.has(nb)) {
            perimSet.add(nb);
            perimCells.push(nb);
          }
        }
      }
    }
    if (!perimCells.length) continue;

    const perimCounts = new Map<number, number>();
    let chromaticPerim = 0;
    for (const nb of perimCells) {
      const cid = grid[nb];
      perimCounts.set(cid, (perimCounts.get(cid) ?? 0) + 1);
      const pLab = paletteOklab[cid];
      if (pLab && Math.hypot(pLab[1], pLab[2]) > 0.045) chromaticPerim++;
    }
    const perimMostlyChromatic = chromaticPerim >= perimCells.length * 0.7;
    let dominantPerimId = perimCells[0] >= 0 ? grid[perimCells[0]] : -1;
    let dominantPerimCnt = 0;
    for (const [cid, cnt] of perimCounts) {
      if (cnt > dominantPerimCnt) {
        dominantPerimCnt = cnt;
        dominantPerimId = cid;
      }
    }

    const trusted = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!wmMask[i] && occupied[i] && grid[i] >= 0) trusted[i] = 1;
    }
    const pending = new Set<number>();
    for (const idx of comp) {
      if (protectedCells.has(idx)) {
        trusted[idx] = 1;
        continue;
      }
      const cid = grid[idx];
      const pLab = cid >= 0 ? paletteOklab[cid] : null;
      const isNeutralWashout =
        perimMostlyChromatic &&
        !!pLab &&
        Math.hypot(pLab[1], pLab[2]) < 0.035 &&
        (pLab[0] > 0.84 || pLab[0] < 0.22);
      const cleanInside =
        cid >= 0 &&
        perimCounts.has(cid) &&
        !isNeutralWashout &&
        distances[idx] <= 0.05 &&
        features[idx].wallVar <= 0.01;
      if (cleanInside) {
        trusted[idx] = 1;
      } else {
        pending.add(idx);
      }
    }

    while (pending.size > 0) {
      const updates: { idx: number; nextId: number }[] = [];
      for (const idx of pending) {
        const cx = idx % w;
        const cy = Math.floor(idx / w);
        const nbVotes = new Map<number, number>();
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const nb = ny * w + nx;
            if (trusted[nb] && grid[nb] >= 0) {
              const weight = dx === 0 || dy === 0 ? 2 : 1;
              nbVotes.set(grid[nb], (nbVotes.get(grid[nb]) ?? 0) + weight);
            }
          }
        }
        if (!nbVotes.size) continue;
        let bestId = -1;
        let bestVote = -1;
        let bestChromaDist = Infinity;
        for (const [cid, vote] of nbVotes) {
          const pLab = paletteOklab[cid];
          const cDist = pLab
            ? Math.hypot(
                corrected[idx][1] - pLab[1],
                corrected[idx][2] - pLab[2],
              )
            : Infinity;
          if (
            vote > bestVote ||
            (vote === bestVote && cDist < bestChromaDist)
          ) {
            bestVote = vote;
            bestChromaDist = cDist;
            bestId = cid;
          }
        }
        if (bestId >= 0) updates.push({ idx, nextId: bestId });
      }
      if (!updates.length) {
        if (dominantPerimId >= 0) {
          for (const idx of pending) {
            grid[idx] = dominantPerimId;
            distances[idx] = Math.min(distances[idx], 0.02);
            trusted[idx] = 1;
            inpainted.push(idx);
          }
        }
        break;
      }
      for (const u of updates) {
        grid[u.idx] = u.nextId;
        distances[u.idx] = Math.min(distances[u.idx], 0.02);
        trusted[u.idx] = 1;
        pending.delete(u.idx);
        inpainted.push(u.idx);
      }
    }
  }
  return inpainted;
}
