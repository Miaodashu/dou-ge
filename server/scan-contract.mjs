// Consistency tag for a single request, not an authentication mechanism.
export function draftRevision(body) {
  const data = JSON.stringify([
    body.scanKind ?? "pegboard_wip",
    body.cols,
    body.rows,
    body.baseGrid,
    body.scanEvidence,
    body.allowedPaletteIds,
    body.manualEmptyCells,
    body.manualAnchors,
    body.manualInpaintRegions,
    body.repairScope,
    body.suspectCells,
    body.reviewOnly,
    body.reviewFinal,
    body.warpedImage,
  ]);
  let tag = 2166136261;
  for (let i = 0; i < data.length; i++)
    tag = Math.imul(tag ^ data.charCodeAt(i), 16777619);
  return "scan-1-" + data.length + "-" + (tag >>> 0).toString(16);
}

export const MAX_SCAN_GROUPS = 256;
export function requireComplete(value) {
  if (
    !value ||
    value.ok === false ||
    value.success === false ||
    value.truncated ||
    value.partial ||
    value.degraded ||
    [value.error, value.errors, value.rejected, value.failures].some((x) =>
      Array.isArray(x) ? x.length : Boolean(x),
    )
  )
    throw Error("模型声明结果不完整，已保留调用前原稿");
}
