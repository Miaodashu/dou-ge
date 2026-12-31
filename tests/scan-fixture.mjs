import { draftRevision } from "../server/scan-contract.mjs";
export function signed(body) {
  return { ...body, draftRevision: draftRevision(body) };
}
export function measured(body, algo) {
  const { cols, rows, manualAnchors = [], manualEmptyCells = [] } = body;
  const grid =
    body.baseGrid?.slice() ??
    Array(cols * rows).fill(algo?.paletteCodes.indexOf("F15") ?? 0);
  for (const i of manualEmptyCells) grid[i] = -1;
  for (const a of manualAnchors) grid[a.cellIndex] = a.paletteId;
  const ids = [...new Set(grid.filter((id) => id >= 0))];
  const groups = ids.map((id) => {
    const rgb = algo?.paletteRgb[id] ?? [239, 234, 110];
    return {
      cells: grid.flatMap((v, i) => (id === v ? [i] : [])),
      trusted: true,
      raw: rgb,
      corrected: rgb,
    };
  });
  const pending = [35, 36, 55, 63, 64].filter((i) => i < grid.length);
  return signed({
    reviewOnly: false,
    reviewFinal: false,
    repairScope: "local_guarded",
    suspectCells: pending,
    manualAnchors,
    manualEmptyCells,
    allowedPaletteIds: algo?.paletteCodes.map((_, i) => i) ?? ids,
    ...body,
    baseGrid: grid,
    scanEvidence: { version: 1, cols, rows, pending, groups },
  });
}
