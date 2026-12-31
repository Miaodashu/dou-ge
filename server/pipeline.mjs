import {
  draftRevision,
  requireComplete,
  MAX_SCAN_GROUPS,
} from "./scan-contract.mjs";
// 5-Step Backend AI Orchestration Pipeline (`POST /api/studio/pipeline`):
//   Step 1: Triage & Scene Masking (VLM)
//   Step 2: always skipped. The measured draft is authoritative.
//   Step 3: render the client-measured groups without re-clustering.
//   Step 4: Swatch-Grounded Palette & Shadow Unification (VLM + Anti-Wipeout/ΔLab Gates)
//   Step 5: Micro-Tile <= 14x14 Structural Repair & Post-Guard (VLM + Protected Cells)
import {
  makeReviewImage,
  parsePhotoReview,
  reviewPrompt,
} from "./pipeline-review.mjs";
import { performance } from "node:perf_hooks";
import { loadPipelineAlgorithm } from "./algorithm-bridge.mjs";
import { decodeImageBytesRgba, encodePngRgba } from "./png-codec.mjs";
import {
  MARD_CODES,
  MARD_NAMES_ZH,
  parseFirstValidJsonObject,
  sanitizeVisionAnalysis,
  sanitizeVisionPatch,
} from "./providers.mjs";
import { redactSecrets } from "./security.mjs";

function cleanText(v, max = 40) {
  return typeof v === "string"
    ? v.replace(/[<>]/g, "").trim().slice(0, max)
    : "";
}

function cleanNormalizedBox(value) {
  if (!Array.isArray(value) || value.length !== 4) return null;
  if (!value.every((n) => typeof n === "number" && Number.isFinite(n))) {
    return null;
  }
  const box = value.map((v) => Math.max(0, Math.min(1, v)));
  if (box[0] >= box[2] || box[1] >= box[3]) return null;
  return box;
}

export function buildTriagePrompt({
  scanKind,
  cols,
  rows,
  lockDimensions = true,
} = {}) {
  const kindText =
    scanKind === "ironed_piece"
      ? "这张照片是已熨烫成型的拼豆成品正交俯拍图（无钉板，可能放在切割垫或桌面，可能有暖光偏色、手影、局部高光或平台水印）。"
      : "这张照片是放在钉板/拼接板上的未熨烫拼豆半成品正交俯拍图（可见钉板与空钉柱，边缘可能有捏板子的手指、镊子或桌面杂物）。";
  const dimText =
    cols && rows
      ? lockDimensions
        ? `当前已锁定网格尺寸为 ${cols} 列 × ${rows} 行。`
        : `参考先验格数约为 ${cols} 列 × ${rows} 行。`
      : "";
  return [
    "你是拼豆实拍光学与场景诊断专家。请仔细观察这张正交拉直实拍图，只输出一个严格合法的 JSON 对象，不要输出 Markdown 代码块或任何解释。",
    kindText,
    dimText,
    "JSON 字段要求：",
    '{"subjectSummary":"图案主体简述", "symmetry":"bilateral_x"|"bilateral_y"|"none", "symmetryAxis":0~1或null,',
    '"subjectBox":[xmin,ymin,xmax,ymax]（0~1 归一化主体外接框）,',
    '"ignoreRegions":[[xmin,ymin,xmax,ymax]]（非拼豆异物排除框：如边缘捏板子的手指、镊子、背景杂物；严禁把拼豆主体框入！）,',
    '"watermarkRegions":[[xmin,ymin,xmax,ymax]]（压在画面或拼豆上的半透明文字/角标水印框）,',
    '"contamination":{"heavyGlare":布尔值（是否有吃掉豆色与轮廓的强镜面反光白斑）,"heavyShadow":布尔值（是否有横跨主体的重手影/手机投影阶梯暗区）,"severeMelt":布尔值（是否严重过熨粘连糊化）,"glareRegions":[[xmin,ymin,xmax,ymax]]},',
    '"backgroundType":"pegboard"|"grid_mat"|"plain"|"unknown",',
    '"lightingCast":{"kind":"neutral"|"warm"|"cool"|"shadow","aOffset":数字,"bOffset":数字,"note":"简述偏色"},',
    '"estimatedCols":整数(4~128), "estimatedRows":整数(4~128), "estimatedColorCount":整数(2~48),',
    '"dominantColors":[{"name":"部位","hex":"#rrggbb","mardCode":"标准MARD色号如H7/F15/H1","weight":0~1}], "confidence":0~1}',
  ]
    .filter(Boolean)
    .join("\n");
}

export class InvalidDecision extends Error {}

export function sanitizeTriageOutput(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    const clean = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/i, "");
    const extracted = parseFirstValidJsonObject(clean);
    if (!extracted.found) {
      throw new Error("Step 1 场景诊断返回了无法解析的内容");
    }
    obj = extracted.value;
  }
  requireComplete(obj);
  if (
    obj.ignoreRegions?.length > 12 ||
    obj.contamination?.glareRegions?.length > 12 ||
    obj.watermarkBoxes?.length > 8 ||
    obj.watermarkRegions?.length > 16
  )
    throw Error("分析区域过多");
  const base = sanitizeVisionAnalysis(obj);
  const src = obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};

  const symRaw = typeof src.symmetry === "string" ? src.symmetry.trim() : "";
  const symmetry = ["bilateral_x", "bilateral_y", "none"].includes(symRaw)
    ? symRaw
    : "none";
  const symmetryAxis =
    typeof src.symmetryAxis === "number" &&
    Number.isFinite(src.symmetryAxis) &&
    src.symmetryAxis >= 0.15 &&
    src.symmetryAxis <= 0.85
      ? +src.symmetryAxis.toFixed(4)
      : symmetry !== "none"
        ? 0.5
        : null;

  const ignoreRegions = [];
  if (Array.isArray(src.ignoreRegions)) {
    for (const item of src.ignoreRegions.slice(0, 12)) {
      const box = cleanNormalizedBox(item);
      if (box) ignoreRegions.push(box);
    }
  }

  const contamRaw =
    src.contamination && typeof src.contamination === "object"
      ? src.contamination
      : {};
  const glareRegions = [];
  if (Array.isArray(contamRaw.glareRegions)) {
    for (const item of contamRaw.glareRegions.slice(0, 12)) {
      const box = cleanNormalizedBox(item);
      if (box) glareRegions.push(box);
    }
  }

  // Also accept 1-based grid watermarkBoxes [{ rowStart, rowEnd, colStart, colEnd }]
  // from ImageAnalyzer if estimatedCols/estimatedRows are present, converting to 0..1.
  const extraWmBoxes = [];
  if (Array.isArray(src.watermarkBoxes)) {
    const cRef = base.estimatedCols || Number(src.cols) || 0;
    const rRef = base.estimatedRows || Number(src.rows) || 0;
    if (cRef >= 4 && rRef >= 4) {
      for (const wb of src.watermarkBoxes.slice(0, 8)) {
        if (!wb || typeof wb !== "object") continue;
        const c0 = Number(wb.colStart ?? wb.c0);
        const c1 = Number(wb.colEnd ?? wb.c1);
        const r0 = Number(wb.rowStart ?? wb.r0);
        const r1 = Number(wb.rowEnd ?? wb.r1);
        if (
          [c0, c1, r0, r1].every(Number.isFinite) &&
          c0 >= 1 &&
          c1 >= c0 &&
          r0 >= 1 &&
          r1 >= r0
        ) {
          const box = cleanNormalizedBox([
            (c0 - 1) / cRef,
            (r0 - 1) / rRef,
            c1 / cRef,
            r1 / rRef,
          ]);
          if (box) extraWmBoxes.push(box);
        }
      }
    }
  }
  const watermarkRegions = [...base.watermarkRegions, ...extraWmBoxes];
  if (watermarkRegions.length > 12) throw Error("合并遮挡框超限");

  const subjectSummary = cleanText(src.subjectSummary, 32);
  if (
    !subjectSummary &&
    !base.subjectBox &&
    base.backgroundType === "unknown" &&
    !base.dominantColors.length &&
    !watermarkRegions.length &&
    !(base.estimatedCols && base.estimatedRows) &&
    !base.estimatedColorCount &&
    !base.lightingCast &&
    !ignoreRegions.length &&
    !glareRegions.length &&
    symmetry === "none" &&
    !["heavyGlare", "heavyShadow", "severeMelt"].some(
      (key) => typeof contamRaw[key] === "boolean",
    )
  ) {
    throw new Error("Step 1 场景诊断未返回有效信息");
  }

  return {
    ...base,
    watermarkRegions,
    subjectSummary,
    symmetry,
    symmetryAxis,
    ignoreRegions,
    contamination: {
      heavyGlare: contamRaw.heavyGlare === true,
      heavyShadow: contamRaw.heavyShadow === true,
      severeMelt: contamRaw.severeMelt === true,
      glareRegions,
    },
  };
}

export function buildClusterUnifyPrompt({
  scanKind,
  cols,
  rows,
  clusters,
  allowedPalette = [],
}) {
  const kindText =
    scanKind === "ironed_piece"
      ? "实拍为熨烫成品（无钉板，注意区分边缘桌面/切割垫杂物色簇与受手影/暖光影响的同色塑料区域）。"
      : "实拍为钉板半成品（可见钉板与空钉柱，注意区分边缘手指/杂物色簇与受光影分割的同色区域）。";

  const whitelistLine =
    Array.isArray(allowedPalette) && allowedPalette.length > 0
      ? "限定可用 MARD 色号白名单（mardCode 必须严格从此列表选取）：" +
        allowedPalette.map((p) => `${p.code}(${p.hex})`).join("、")
      : "mardCode 请优先从右侧同屏比色表画出的各簇 Top-5 标准 MARD 色块中拍板选定（也可填相邻标准 MARD 色号）。";

  const clusterLines = clusters
    .map((c) => {
      const cands = c.topCandidates
        .map((t) => {
          const zh = MARD_NAMES_ZH.get(t.code);
          return zh ? `${t.code}(${zh}):${t.hex}` : `${t.code}:${t.hex}`;
        })
        .join(",");
      return `#${c.clusterId}(${c.cellCount}格,区=${c.zone}${c.touchBorder ? ",贴边" : ""},初筛=${c.initialCode},Top5=[${cands}])`;
    })
    .join("；");

  return [
    "你是拼豆同屏比色定号与跨光影合簇主脑（PatternCorrector）。请对照图 1（实拍图）与图 2（左：#1..#K 连通细色簇编号地图；右：每簇实拍采样色块 vs Top-5 MARD 291 标准真实 RGB 色块比色表），只输出严格合法的 JSON 对象，不要输出解释文字。",
    kindText,
    `当前盘面 ${cols} 列 × ${rows} 行，共凝聚为 ${clusters.length} 个保细节细色簇：${clusterLines}。`,
    whitelistLine,
    "四大任务：",
    "1) emptyClusterIds：仅将漏网的贴边手指、镊子或桌面背景杂物色簇编号标入 emptyClusterIds（严禁擦除图案主体内部或浅色细节！）；",
    "2) merges（亦兼容字段名 mergeColorGroups）：找出因手影、明暗渐变或反光被拆成不同编号、但在图案语义上属于同一种塑料拼豆的细色簇组，合并至干净色组；刻意区分的浅色层次可标入 keepSeparate；",
    "3) assignments（亦兼容字段名 replaceColors）：结合原图冷暖光与图 2 右侧真实 MARD 291 标准色块，为需要纠偏的色簇选定准确 mardCode；",
    "4) focusWindows / repairCells：对压有半透明文字水印或反光遮挡的局部区域标出最多 2 个微距窗口 focusWindows（1-based colStart, rowStart, cols<=14, rows<=14）或按连续纹理给出遮挡格 repairCells。",
    'JSON 格式：{"emptyClusterIds":[整数],"merges":[{"clusterIds":[整数,整数],"mardCode":"MARD色号","reason":"简述"}],"keepSeparate":[[整数,整数]],"assignments":[{"clusterId":整数,"mardCode":"MARD色号"}],"repairCells":[{"col":整数,"row":整数,"mardCode":"MARD色号或EMPTY"}],"uncertainCells":[{"col":整数,"row":整数,"reason":"简述"}],"focusWindows":[{"colStart":整数,"rowStart":整数,"cols":整数,"rows":整数,"reason":"简述"}],"note":"总结"}',
  ].join("\n");
}

export function sanitizeClusterDecisions(
  raw,
  { maxClusterId = 48, cols = 128, rows = 128, allowedCodes } = {},
) {
  let parsed = raw;
  if (typeof raw === "string") {
    const clean = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/i, "");
    const extracted = parseFirstValidJsonObject(clean);
    if (!extracted.found) {
      throw new InvalidDecision("Step 4 合簇定色返回了无法解析的内容");
    }
    parsed = extracted.value;
  }
  const obj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};

  requireComplete(obj);
  const bounds = {
    emptyClusterIds: maxClusterId,
    merges: 32,
    mergeColorGroups: 32,
    keepSeparate: maxClusterId * maxClusterId,
    assignments: maxClusterId,
    replaceColors: maxClusterId,
    repairCells: 256,
    uncertainCells: cols * rows,
    focusWindows: 2,
  };
  for (const [key, limit] of Object.entries(bounds)) {
    if (
      obj[key] !== undefined &&
      (!Array.isArray(obj[key]) || obj[key].length > limit)
    )
      throw new InvalidDecision("比色列表格式或长度异常");
  }
  const allowedSet =
    Array.isArray(allowedCodes) && allowedCodes.length > 0
      ? new Set(allowedCodes.map((c) => String(c).trim().toUpperCase()))
      : null;

  const validCode = (rawCode) => {
    if (typeof rawCode !== "string") return null;
    const c = rawCode.trim().toUpperCase();
    if (!c || (MARD_CODES.size && !MARD_CODES.has(c))) return null;
    if (allowedSet && !allowedSet.has(c)) return null;
    return c;
  };

  const validCid = (v) => {
    const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
    return Number.isInteger(n) && n >= 1 && n <= maxClusterId ? n : null;
  };

  const emptyClusterIds = [];
  if (Array.isArray(obj.emptyClusterIds)) {
    for (const item of obj.emptyClusterIds) {
      const id = validCid(item);
      if (id !== null && !emptyClusterIds.includes(id))
        emptyClusterIds.push(id);
    }
  }

  const rawMerges = Array.isArray(obj.merges)
    ? obj.merges
    : Array.isArray(obj.mergeColorGroups)
      ? obj.mergeColorGroups
      : null;
  const merges = [];
  if (
    (obj.merges && obj.mergeColorGroups) ||
    (obj.assignments && obj.replaceColors)
  )
    throw new InvalidDecision("比色指令重复");
  if (rawMerges) {
    for (const m of rawMerges) {
      if (!m || typeof m !== "object") continue;
      const list = Array.isArray(m.clusterIds)
        ? m.clusterIds
        : Array.isArray(m.groupIds)
          ? m.groupIds
          : null;
      if (!list) continue;
      if (list.length > maxClusterId)
        throw new InvalidDecision("合并组成员超限");
      const code = validCode(m.mardCode ?? m.targetCode);
      if (!code) continue;
      const ids = [];
      for (const rawId of list) {
        const id = validCid(rawId);
        if (id !== null && !ids.includes(id)) ids.push(id);
      }
      if (ids.length >= 2) {
        merges.push({
          clusterIds: ids,
          mardCode: code,
          reason: cleanText(m.reason, 32),
        });
      }
    }
  }

  const keepSeparate = [];
  if (Array.isArray(obj.keepSeparate)) {
    for (const pair of obj.keepSeparate) {
      if (!Array.isArray(pair) || pair.length !== 2)
        throw new InvalidDecision("分离对格式异常");
      const a = validCid(pair[0]),
        b = validCid(pair[1]);
      if (a !== null && b !== null && a !== b) {
        keepSeparate.push([a, b]);
      }
    }
  }

  const rawAssignments = Array.isArray(obj.assignments)
    ? obj.assignments
    : Array.isArray(obj.replaceColors)
      ? obj.replaceColors
      : null;
  const assignments = [];
  if (rawAssignments) {
    for (const a of rawAssignments) {
      if (!a || typeof a !== "object") continue;
      const id = validCid(a.clusterId ?? a.groupId);
      const code = validCode(a.mardCode ?? a.toCode);
      if (id !== null && code) {
        assignments.push({ clusterId: id, mardCode: code });
      }
    }
  }

  const repairCells = [];
  if (Array.isArray(obj.repairCells)) {
    for (const item of obj.repairCells) {
      if (!item || typeof item !== "object") continue;
      const { col, row } = item;
      if (
        !Number.isInteger(col) ||
        !Number.isInteger(row) ||
        col < 1 ||
        col > cols ||
        row < 1 ||
        row > rows ||
        typeof item.mardCode !== "string"
      )
        continue;
      const rawCode = item.mardCode.trim().toUpperCase();
      if (!rawCode) continue;
      if (rawCode === "EMPTY") {
        repairCells.push({ col, row, mardCode: null });
      } else {
        const code = validCode(rawCode);
        if (code) repairCells.push({ col, row, mardCode: code });
      }
    }
  }

  const proposed = new Map();
  function record(key, code) {
    if (proposed.has(key) && proposed.get(key) !== code)
      throw new InvalidDecision("同一目标收到冲突的改色建议");
    proposed.set(key, code);
  }
  for (const merge of merges)
    for (const id of merge.clusterIds) record(id, merge.mardCode);
  for (const item of assignments) record(item.clusterId, item.mardCode);
  for (const cell of repairCells)
    record(cell.col + "," + cell.row, cell.mardCode);
  const uncertainCells = [];
  if (Array.isArray(obj.uncertainCells)) {
    for (const item of obj.uncertainCells) {
      if (!item || typeof item !== "object") continue;
      const { col, row } = item;
      if (
        Number.isInteger(col) &&
        col >= 1 &&
        col <= cols &&
        Number.isInteger(row) &&
        row >= 1 &&
        row <= rows
      ) {
        uncertainCells.push({
          col,
          row,
          reason: cleanText(item.reason, 28),
        });
      }
    }
  }

  const focusWindows = [];
  if (Array.isArray(obj.focusWindows)) {
    for (const fw of obj.focusWindows) {
      if (!fw || typeof fw !== "object") continue;
      const { colStart, rowStart, cols: wCols, rows: wRows } = fw;
      if (
        ![colStart, rowStart, wCols, wRows].every(Number.isInteger) ||
        colStart < 1 ||
        rowStart < 1 ||
        wCols < 1 ||
        wRows < 1 ||
        wCols > 14 ||
        wRows > 14 ||
        colStart + wCols - 1 > cols ||
        rowStart + wRows - 1 > rows
      )
        continue;
      focusWindows.push({
        colStart,
        rowStart,
        cols: wCols,
        rows: wRows,
        reason: cleanText(fw.reason, 28),
      });
    }
  }

  // An explicit confirmation requires explicit empty arrays (merges/mergeColorGroups
  // and assignments/replaceColors); a bare `{}` or an all-rejected payload fails closed.
  const mergeArr = obj.merges ?? obj.mergeColorGroups;
  const assignArr = obj.assignments ?? obj.replaceColors;
  const confirmed =
    [mergeArr, assignArr].every(
      (items) => Array.isArray(items) && items.length === 0,
    ) &&
    [obj.emptyClusterIds, obj.focusWindows, obj.repairCells].every(
      (items) =>
        items === undefined || (Array.isArray(items) && items.length === 0),
    );
  if (
    !confirmed &&
    !emptyClusterIds.length &&
    !merges.length &&
    !keepSeparate.length &&
    !assignments.length &&
    !repairCells.length &&
    !uncertainCells.length &&
    !focusWindows.length
  ) {
    throw new InvalidDecision("Step 4 合簇定色未返回有效决策，已保留原稿");
  }

  return {
    emptyClusterIds,
    merges,
    keepSeparate,
    assignments,
    repairCells,
    uncertainCells,
    focusWindows,
    note: cleanText(obj.note, 64),
  };
}

export function buildMicroTilePrompt({
  scanKind,
  window: win,
  allowedPalette = [],
  hasMirrorRef = false,
  preserveOccupancy = false,
}) {
  const cEnd = win.colStart + win.cols - 1;
  const rEnd = win.rowStart + win.rows - 1;
  const mirrorNote = hasMirrorRef
    ? "面板 3（3:MIRROR-REF）为水平对称侧实拍镜像参考，可用于核对被反光遮挡的对称五官或轮廓。"
    : "";
  const paletteStr = allowedPalette
    .map((p) => `${p.code}(${p.hex})`)
    .join("、");

  return [
    `你是拼豆微距五官与断线修补专家。请观察这张高清微距多联图（面板 1:PHOTO 为列 ${win.colStart}..${cEnd}、行 ${win.rowStart}..${rEnd} 的放大实拍局部；面板 2:DRAFT 为当前豆稿与青色可疑框；底部为本作品已确认色卡条），只输出严格合法的 JSON 对象。`,
    scanKind === "ironed_piece"
      ? "实拍为熨烫成品，请辨认微孔与色块边界。"
      : "实拍为钉板半成品，空钉柱填 EMPTY。",
    mirrorNote,
    preserveOccupancy
      ? "本次仅允许给已有豆子的格子提议换色，不可增删豆子。空格和不确定的格子直接跳过。"
      : "",
    `严格坐标范围：col 只能取 ${win.colStart}..${cEnd}，row 只能取 ${win.rowStart}..${rEnd}（与面板四周边框标尺数字完全一致）。`,
    paletteStr
      ? `可用色号白名单（只能选此列表色号或填 EMPTY）：${paletteStr}。`
      : "请使用标准 MARD 色号或 EMPTY。",
    "仅输出青色可疑框内确实漏豆、断线或错色的格子补丁（最多 48 格）。保留原有留空、孤立装饰、反光点及非对称细节，水印文字不能当豆。无法确定时不改。",
    'JSON 格式：{"patches":[{"col":整数,"row":整数,"mardCode":"色号或EMPTY"}],"note":"简述"}',
  ]
    .filter(Boolean)
    .join("\n");
}

function makeChildTimeoutSignal(parentSignal, timeoutMs) {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(parentSignal.reason);
  if (parentSignal?.aborted) {
    ctrl.abort(parentSignal.reason);
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(
    () => ctrl.abort(new Error("STEP_TIMEOUT")),
    timeoutMs,
  );
  timer.unref?.();
  return {
    signal: ctrl.signal,
    cleanup() {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function syncClustersWithFinalGrid(
  clusters,
  finalGrid,
  paletteCodes,
  paletteHex,
  lockedCellSet = new Set(),
) {
  // Rebuild exact cellIndices per cluster after Step 5 micro-patches while keeping
  // each cluster's semantic identity & topCandidates intact for UI 1-click recolor.
  // Manually locked cells are excluded from interactive recolor clusters.
  const assignedCell = new Uint8Array(finalGrid.length);
  const out = [];
  for (const cl of clusters) {
    const kept = [];
    for (const idx of cl.cellIndices) {
      if (lockedCellSet.has(idx)) continue;
      if (finalGrid[idx] === cl.paletteId) {
        kept.push(idx);
        assignedCell[idx] = 1;
      }
    }
    if (kept.length > 0) {
      out.push({
        ...cl,
        cellCount: kept.length,
        cellIndices: kept,
      });
    }
  }
  // Group any newly patched non-locked cells whose colour matches an existing cluster or form a small patch cluster
  const extraByPid = new Map();
  for (let i = 0; i < finalGrid.length; i++) {
    const pid = finalGrid[i];
    if (pid < 0 || assignedCell[i] || lockedCellSet.has(i)) continue;
    const match = out.find((c) => c.paletteId === pid);
    if (match) {
      match.cellIndices.push(i);
      match.cellCount = match.cellIndices.length;
    } else {
      let arr = extraByPid.get(pid);
      if (!arr) {
        arr = [];
        extraByPid.set(pid, arr);
      }
      arr.push(i);
    }
  }
  for (const [pid, indices] of extraByPid) {
    const code = paletteCodes[pid];
    if (!code) continue;
    out.push({
      clusterId: out.length + 1,
      mardCode: code,
      paletteId: pid,
      hex: paletteHex[pid],
      cellCount: indices.length,
      cellIndices: indices,
      topCandidates: [code],
      mergedFrom: [],
    });
  }
  out.sort((a, b) => b.cellCount - a.cellCount);
  return out.map((c, idx) => ({ ...c, clusterId: idx + 1 }));
}

// Build the comparison board from the browser's measured groups. Do not
// resample the resized transport image or use paint locks as lighting anchors.
function measuredBoard(
  algo,
  evidence,
  grid,
  cols,
  rows,
  pool,
  empty,
  anchors,
  photo,
) {
  const fail = () => {
    throw Object.assign(Error("实采色组与当前稿不一致"), { status: 400 });
  };
  const validIndex = (i) => Number.isInteger(i) && i >= 0 && i < cols * rows;
  const triple = (a) =>
    Array.isArray(a) &&
    a.length === 3 &&
    a.every((x) => Number.isInteger(x) && x >= 0 && x <= 255);
  if (
    !grid ||
    !pool?.length ||
    evidence?.version !== 1 ||
    evidence.cols !== cols ||
    evidence.rows !== rows ||
    !Array.isArray(evidence.groups) ||
    evidence.groups.length > MAX_SCAN_GROUPS ||
    !Array.isArray(evidence.pending) ||
    evidence.pending.length > grid.length ||
    !evidence.pending.every(validIndex) ||
    empty.some((i) => grid[i] !== -1) ||
    anchors.some((a) => grid[a.cellIndex] !== a.paletteId)
  )
    fail();
  const seen = new Set(),
    fixed = new Set(anchors.map((a) => a.cellIndex));
  const clusters = evidence.groups.map((g, index) => {
    if (
      !g ||
      !Array.isArray(g.cells) ||
      !g.cells.length ||
      g.cells.length > grid.length ||
      !triple(g.raw) ||
      !triple(g.corrected)
    )
      fail();
    if (g.trusted !== undefined && typeof g.trusted !== "boolean") fail();
    if (
      g.cellRgb !== undefined &&
      (!Array.isArray(g.cellRgb) ||
        g.cellRgb.length !== g.cells.length ||
        !g.cellRgb.every(triple))
    )
      fail();
    const pid = grid[g.cells[0]];
    let border = false,
      sx = 0,
      sy = 0;
    for (const i of g.cells) {
      if (
        !validIndex(i) ||
        seen.has(i) ||
        pid < 0 ||
        grid[i] !== pid ||
        (!fixed.has(i) && !pool.includes(pid))
      )
        fail();
      seen.add(i);
      const x = i % cols,
        y = Math.floor(i / cols);
      sx += x;
      sy += y;
      border ||= x === 0 || x === cols - 1 || y === 0 || y === rows - 1;
    }
    const x = sx / g.cells.length / cols,
      y = sy / g.cells.length / rows;
    return {
      clusterId: index + 1,
      cellCount: g.cells.length,
      cellIndices: g.cells,
      initialPaletteId: pid,
      initialCode: algo.paletteCodes[pid],
      sampleRgb: g.raw,
      calibratedRgb: g.corrected,
      calibratedLab: algo.rgbToOklab(...g.corrected),
      touchBorder: border,
      zone:
        y < 0.25
          ? "top"
          : y > 0.75
            ? "bottom"
            : x < 0.25
              ? "left"
              : x > 0.75
                ? "right"
                : "center",
      inIgnoreOrWatermark: 0,
      isHighContrastAccent: false,
      topCandidates: algo.rankedSwatches(g.corrected, pool, 5).map((c) => ({
        paletteId: c.id,
        code: c.code,
        hex: c.hex,
        rgb: algo.paletteRgb[c.id],
        dist: c.delta,
      })),
    };
  });
  if (!seen.size || grid.some((id, i) => id >= 0 && !seen.has(i))) fail();
  const sheet = algo.renderSuperpixelWorkbenchRgba({ cols, rows, clusters });
  return {
    cols,
    rows,
    clusters,
    step3Grid: grid.slice(),
    effectiveEmptySeeds: empty,
    lowConfidenceCells: evidence.pending,
    ignoredCellsCleared: 0,
    alignedRgba: photo.rgba,
    alignedWidth: photo.width,
    alignedHeight: photo.height,
    workbenchRgba: sheet.rgba,
    workbenchWidth: sheet.width,
    workbenchHeight: sheet.height,
  };
}

export async function runStudioPipeline({
  body,
  warpedImg,
  apiKey,
  provider,
  resolvedVisionModel,
  request,
  signal,
  loadAlgorithm,
  onEvent,
  timeBudgets = {},
  decodeOptions = {},
}) {
  const tPipelineStart = performance.now();
  const budgets = {
    totalMs: timeBudgets.totalMs ?? 115_000,
    step1Ms: timeBudgets.step1Ms ?? 25_000,
    step4Ms: timeBudgets.step4Ms ?? 30_000,
    step5Ms: timeBudgets.step5Ms ?? 22_000,
    step5MinRemainingMs: timeBudgets.step5MinRemainingMs ?? 8_000,
  };

  const algo = await loadPipelineAlgorithm(loadAlgorithm);
  const { paletteCodes, paletteHex, craftScore, enforceProtectedCells } = algo;

  const decodedOrig = await decodeImageBytesRgba(
    warpedImg.bytes,
    warpedImg.mime,
    decodeOptions,
  );
  if (!decodedOrig.ok) {
    const err = new Error(
      decodedOrig.reason === "UNSUPPORTED_FORMAT_WITHOUT_CANVAS"
        ? "当前服务端仅支持 PNG 格式底图直传，请使用 PNG 格式重试"
        : decodedOrig.reason || "无法解码实拍底图",
    );
    err.status = 400;
    throw err;
  }

  const cols = body.cols;
  const rows = body.rows;
  const scanKind =
    body.scanKind === "ironed_piece" ? "ironed_piece" : "pegboard_wip";
  const lockDimensions = body.lockDimensions !== false;
  const nCells = cols * rows;

  const baseGrid =
    Array.isArray(body.baseGrid) && body.baseGrid.length === nCells
      ? body.baseGrid.map((v) =>
          typeof v === "number" &&
          Number.isInteger(v) &&
          v >= 0 &&
          v < paletteCodes.length
            ? v
            : -1,
        )
      : null;

  const allowedPaletteIds = Array.isArray(body.allowedPaletteIds)
    ? [
        ...new Set(
          body.allowedPaletteIds.filter(
            (id) =>
              typeof id === "number" &&
              Number.isInteger(id) &&
              id >= 0 &&
              id < paletteCodes.length,
          ),
        ),
      ]
    : undefined;

  const manualEmptyCells = Array.isArray(body.manualEmptyCells)
    ? body.manualEmptyCells.filter(
        (idx) =>
          typeof idx === "number" &&
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < nCells,
      )
    : [];

  const manualAnchors = Array.isArray(body.manualAnchors)
    ? body.manualAnchors.filter(
        (a) =>
          a &&
          typeof a === "object" &&
          Number.isInteger(a.cellIndex) &&
          a.cellIndex >= 0 &&
          a.cellIndex < nCells &&
          Number.isInteger(a.paletteId) &&
          a.paletteId >= 0 &&
          a.paletteId < paletteCodes.length,
      )
    : [];

  const manualInpaintRegions = Array.isArray(body.manualInpaintRegions)
    ? body.manualInpaintRegions
        .slice(0, 16)
        .map(cleanNormalizedBox)
        .filter(Boolean)
    : [];

  const validIndex = (i) => Number.isInteger(i) && i >= 0 && i < nCells;
  const unique = (a) => Array.isArray(a) && new Set(a).size === a.length;
  const suspect = body.suspectCells;
  if (
    ![cols, rows].every((n) => Number.isInteger(n) && n >= 4 && n <= 128) ||
    !["local_guarded", "full_redraw"].includes(body.repairScope) ||
    typeof body.reviewOnly !== "boolean" ||
    typeof body.reviewFinal !== "boolean" ||
    (body.enablePhotometricCleanse !== undefined &&
      body.enablePhotometricCleanse !== false) ||
    !body.scanEvidence ||
    (body.lockDimensions !== undefined && body.lockDimensions !== true) ||
    (body.scanKind !== undefined &&
      !["pegboard_wip", "ironed_piece"].includes(body.scanKind)) ||
    !unique(body.scanEvidence.pending) ||
    !unique(body.allowedPaletteIds) ||
    !allowedPaletteIds?.length ||
    allowedPaletteIds.length !== body.allowedPaletteIds.length ||
    !unique(body.manualEmptyCells) ||
    manualEmptyCells.length !== body.manualEmptyCells.length ||
    !Array.isArray(body.manualAnchors) ||
    manualAnchors.length !== body.manualAnchors.length ||
    !unique([...manualEmptyCells, ...manualAnchors.map((a) => a.cellIndex)]) ||
    !baseGrid ||
    baseGrid.some((id, i) => id !== body.baseGrid[i]) ||
    ((body.repairScope === "local_guarded" || suspect !== undefined) &&
      (!unique(suspect) || !suspect.every(validIndex))) ||
    (body.manualInpaintRegions !== undefined &&
      (!Array.isArray(body.manualInpaintRegions) ||
        manualInpaintRegions.length !== body.manualInpaintRegions.length)) ||
    draftRevision(body) !== body.draftRevision
  )
    throw Object.assign(Error("实采色组、版本或授权无效"), { status: 400 });
  const guarded = body.repairScope === "local_guarded";
  const editable = guarded ? new Uint8Array(nCells) : undefined;
  if (editable) {
    if (
      !baseGrid ||
      baseGrid.some((id, i) => id !== body.baseGrid[i]) ||
      !Array.isArray(body.suspectCells) ||
      body.suspectCells.some(
        (i) => !Number.isInteger(i) || i < 0 || i >= nCells,
      )
    ) {
      throw Object.assign(new Error("底稿或待修格无效"), { status: 400 });
    }
    for (const idx of body.suspectCells) editable[idx] = 1;
    for (const idx of manualEmptyCells) editable[idx] = 0;
    for (const a of manualAnchors) editable[a.cellIndex] = 0;
  }
  const protect = (grid) =>
    enforceProtectedCells(grid, {
      baseGrid: baseGrid ?? grid,
      cols,
      rows,
      manualEmptyCells,
      manualAnchors,
      repairScope: body.repairScope,
      suspectMask: editable,
    });
  const measured = measuredBoard(
    algo,
    body.scanEvidence,
    baseGrid,
    cols,
    rows,
    allowedPaletteIds,
    manualEmptyCells,
    manualAnchors,
    decodedOrig,
  );
  const reviewEnabled = body.reviewFinal === true;
  if (body.reviewOnly === true) {
    if (!measured || !reviewEnabled)
      throw Object.assign(Error("原图复核需要实采稿与确认"), { status: 400 });
    const locked = new Set([
      ...manualEmptyCells,
      ...manualAnchors.map((a) => a.cellIndex),
    ]);
    const timeout = makeChildTimeoutSignal(
      signal,
      Math.min(budgets.totalMs, timeBudgets.reviewMs ?? 18_000),
    );
    try {
      timeout.signal.throwIfAborted();
      const raw = await provider.analyze({
        singleAttempt: true,
        apiKey,
        model: resolvedVisionModel,
        request,
        signal: timeout.signal,
        prompt: reviewPrompt(cols, rows),
        image: makeReviewImage(algo, decodedOrig, baseGrid, cols, rows),
      });
      timeout.signal.throwIfAborted();
      const reviewIssues = parsePhotoReview(raw, cols, rows, locked);
      const summary = `仅复核，标出 ${reviewIssues.length} 处待核对位置，未修改成稿`;
      const score = craftScore(baseGrid, cols, rows).total;
      return {
        type: "result",
        draftRevision: body.draftRevision,
        ok: true,
        cols,
        rows,
        grid: baseGrid,
        reviewIssues,
        reviewRoundsUsed: 1,
        lowConfidenceCells: measured.lowConfidenceCells,
        degraded: false,
        partialWarning: "",
        confirmedPaletteIds: [...new Set(baseGrid.filter((id) => id >= 0))],
        clusters: [],
        stats: {
          ignoredCellsCleared: 0,
          mergedClusterGroups: 0,
          recoloredClusters: 0,
          microPatchedCells: 0,
          scoreBefore: score,
          scoreAfter: score,
          reviewRoundsUsed: 1,
        },
        steps: [
          {
            id: "review",
            index: 1,
            total: 1,
            label: "原图对照复核",
            status: "done",
            summary,
            ms: Math.round(performance.now() - tPipelineStart),
          },
        ],
        summary,
      };
    } finally {
      timeout.cleanup();
    }
  }
  // One consent permits one read-only review, independent of client hints.
  const totalStepCount = reviewEnabled ? 6 : 5;

  const steps = [];
  const emitStep = (stepObj) => {
    const normalized = { ...stepObj, total: totalStepCount };
    const idx = steps.findIndex((s) => s.id === normalized.id);
    if (idx >= 0) steps[idx] = normalized;
    else steps.push(normalized);
    onEvent?.({ type: "step", step: normalized });
  };

  const safeErrMsg = (err, fallbackText) =>
    redactSecrets(err instanceof Error ? err.message : fallbackText, [apiKey]);

  let degraded = false;
  let partialWarning = "";
  let anyAiStepSucceeded = false;
  let firstUpstreamError = null;

  // =========================================================================
  // Step 1: Triage & Scene Masking (VLM)
  // =========================================================================
  let triage = {
    subjectSummary: "",
    symmetry: "none",
    symmetryAxis: null,
    subjectBox: null,
    ignoreRegions: [],
    watermarkRegions: [],
    contamination: {
      heavyGlare: false,
      heavyShadow: false,
      severeMelt: false,
      glareRegions: [],
    },
    backgroundType: "unknown",
    lightingCast: null,
    estimatedCols: cols,
    estimatedRows: rows,
    estimatedColorCount: null,
    dominantColors: [],
    confidence: 0,
  };

  emitStep({
    id: "triage",
    index: 1,
    total: 5,
    label: "识别主体与手影干扰区",
    status: "running",
    summary: "正在分析主体边界、手指杂物与光影偏色…",
    ms: 0,
  });
  const tStep1 = performance.now();
  {
    const sub = makeChildTimeoutSignal(signal, budgets.step1Ms);
    try {
      const rawTriage = await provider.analyze({
        singleAttempt: true,
        apiKey,
        model: resolvedVisionModel,
        prompt: buildTriagePrompt({ scanKind, cols, rows, lockDimensions }),
        image: warpedImg,
        request,
        signal: sub.signal,
      });
      triage = sanitizeTriageOutput(rawTriage);
      anyAiStepSucceeded = true;
      const flags = [];
      if (triage.ignoreRegions.length) {
        flags.push(`检出 ${triage.ignoreRegions.length} 处边缘异物框`);
      }
      if (triage.watermarkRegions.length) {
        flags.push(`检出 ${triage.watermarkRegions.length} 处水印框`);
      }
      if (triage.contamination.heavyGlare) flags.push("强镜面反光");
      if (triage.contamination.heavyShadow) flags.push("明显手影暗区");
      if (triage.contamination.severeMelt) flags.push("过熨粘连");
      emitStep({
        id: "triage",
        index: 1,
        total: 5,
        label: "识别主体与手影干扰区",
        status: "done",
        summary: flags.length ? flags.join("、") : "画面干净，未见重度遮挡污染",
        ms: Math.round(performance.now() - tStep1),
      });
    } finally {
      sub.cleanup();
    }
  }

  const activeImageForVlm = warpedImg;
  emitStep({
    id: "cleanse",
    index: 2,
    label: "光照校正",
    status: "skipped",
    summary: "沿用本机实采，不调用图像生成",
    ms: 0,
  });
  // =========================================================================
  // Step 3: Subpixel Lattice & Set-of-Mark Superpixel Workbench (Deterministic)
  // =========================================================================
  emitStep({
    id: "workbench",
    index: 3,
    total: 5,
    label: "亚像素锁格与同屏比色台",
    status: "running",
    summary: "正在核对本机实采色组与当前稿…",
    ms: 0,
  });
  const tStep3 = performance.now();
  const mergedWatermarks = [
    ...triage.watermarkRegions,
    ...manualInpaintRegions,
  ];
  const wb = measured;
  const workbenchPngBytes = encodePngRgba(
    wb.workbenchRgba,
    wb.workbenchWidth,
    wb.workbenchHeight,
  );

  // Checkpoint 1: Step 3 deterministic grid & clusters
  let bestGrid = protect(wb.step3Grid);
  let bestClusters = wb.clusters.map((c) => ({
    clusterId: c.clusterId,
    mardCode: c.initialCode,
    paletteId: c.initialPaletteId,
    hex: paletteHex[c.initialPaletteId],
    cellCount: c.cellCount,
    cellIndices: c.cellIndices,
    topCandidates: c.topCandidates.map((t) => t.code),
    mergedFrom: [c.clusterId],
  }));
  let confirmedPaletteIds = [...new Set(bestClusters.map((c) => c.paletteId))];
  let totalIgnoredCleared = wb.ignoredCellsCleared;
  let mergedClusterGroups = 0;
  let recoloredClusters = 0;
  let microPatchedCells = 0;
  let correctorUncertainCells = [];

  // Mask of watermark / glare / low-confidence cells eligible for PatternCorrector repairCells
  const repairableMask = algo.buildSuspectMask({
    grid: wb.step3Grid,
    w: cols,
    h: rows,
    lowConfidenceCells: wb.lowConfidenceCells,
    watermarkRegions: [
      ...mergedWatermarks,
      ...triage.contamination.glareRegions,
    ],
    emptySeeds: wb.effectiveEmptySeeds,
    anchors: manualAnchors,
    bufferRadius: 1,
  }).mask;
  if (measured && !editable) repairableMask.fill(0);
  if (editable) {
    for (let i = 0; i < repairableMask.length; i++) {
      if (!editable[i]) repairableMask[i] = 0;
    }
  }

  emitStep({
    id: "workbench",
    index: 3,
    total: 5,
    label: "亚像素锁格与同屏比色台",
    status: "done",
    summary: `凝聚为 ${wb.clusters.length} 个连通色簇并生成 Top-5 MARD 比色台${wb.ignoredCellsCleared > 0 ? `（剔除 ${wb.ignoredCellsCleared} 格边缘异物）` : ""}`,
    ms: Math.round(performance.now() - tStep3),
  });

  // =========================================================================
  // Step 4: Swatch-Grounded Palette & Shadow Unification (VLM)
  // =========================================================================
  let step4Succeeded = false;
  let plan,
    separate = [];

  if (wb.clusters.length === 0) {
    emitStep({
      id: "palette_unify",
      index: 4,
      total: 5,
      label: "同屏比色卡合簇定色",
      status: "skipped",
      summary: "当前盘面无待合簇豆块",
      ms: 0,
    });
  } else {
    emitStep({
      id: "palette_unify",
      index: 4,
      total: 5,
      label: "同屏比色卡合簇定色",
      status: "running",
      summary: `正在对照 ${wb.clusters.length} 组真实 MARD 色块执行跨光影合簇…`,
      ms: 0,
    });
    const tStep4 = performance.now();
    const allowedPaletteMeta = allowedPaletteIds?.map((id) => ({
      code: paletteCodes[id],
      hex: paletteHex[id],
    }));
    const allowedCodes = allowedPaletteMeta?.map((p) => p.code);
    const sub = makeChildTimeoutSignal(signal, budgets.step4Ms);
    try {
      const rawDecisions = await provider.analyze({
        singleAttempt: true,
        apiKey,
        model: resolvedVisionModel,
        prompt:
          buildClusterUnifyPrompt({
            scanKind,
            cols,
            rows,
            clusters: wb.clusters,
            allowedPalette: allowedPaletteMeta,
          }) +
          (measured
            ? "\n当前实采稿占格锁定，emptyClusterIds 必须为空，漏豆与多豆只可列入 uncertainCells。"
            : ""),
        image: activeImageForVlm,
        images: [
          activeImageForVlm,
          { bytes: workbenchPngBytes, mime: "image/png" },
        ],
        request,
        signal: sub.signal,
      });
      const decisions = sanitizeClusterDecisions(rawDecisions, {
        maxClusterId: wb.clusters.length,
        cols,
        rows,
        allowedCodes,
      });
      decisions.emptyClusterIds = [];
      separate = decisions.keepSeparate;
      plan = algo.selectMicroTileWindows({
        grid: wb.step3Grid,
        cols,
        rows,
        editable,
        lowConfidenceCells: wb.lowConfidenceCells,
        focusWindows: decisions.focusWindows,
        watermarkRegions: mergedWatermarks,
        glareRegions: triage.contamination.glareRegions,
        manualEmptyCells: wb.effectiveEmptySeeds,
        manualAnchors,
        maxWindows: 2,
        maxSide: 14,
      });
      decisions.repairCells = decisions.repairCells.filter((c) => {
        const i = (c.row - 1) * cols + c.col - 1;
        return (
          editable?.[i] &&
          plan.suspectMask[i] &&
          repairableMask[i] &&
          baseGrid[i] >= 0 &&
          c.mardCode &&
          c.mardCode !== "EMPTY" &&
          plan.windows.some(
            (w) =>
              c.col >= w.colStart &&
              c.row >= w.rowStart &&
              c.col < w.colStart + w.cols &&
              c.row < w.rowStart + w.rows,
          )
        );
      });
      const applied = algo.applyClusterDecisions(wb, decisions, {
        allowedPaletteIds,
        manualEmptyCells,
        manualAnchors,
        repairableMask,
      });
      bestGrid = protect(applied.grid);
      bestClusters = applied.clusters;
      confirmedPaletteIds = applied.confirmedPaletteIds;
      totalIgnoredCleared += applied.erasedBeadCount;
      mergedClusterGroups = applied.mergedGroupCount;
      recoloredClusters = applied.recoloredClusterCount;

      correctorUncertainCells = decisions.uncertainCells ?? [];
      step4Succeeded = true;
      anyAiStepSucceeded = true;

      const s4Parts = [];
      if (applied.erasedBeadCount > 0) {
        s4Parts.push(`擦除 ${applied.erasedBeadCount} 格贴边杂物`);
      }
      if (applied.mergedGroupCount > 0) {
        s4Parts.push(`合并 ${applied.mergedGroupCount} 组阴影同色簇`);
      }
      if (applied.recoloredClusterCount > 0) {
        s4Parts.push(`校准 ${applied.recoloredClusterCount} 簇色号`);
      }
      emitStep({
        id: "palette_unify",
        index: 4,
        total: 5,
        label: "同屏比色卡合簇定色",
        status: "done",
        summary: s4Parts.length
          ? s4Parts.join("、")
          : `确认 ${bestClusters.length} 个色簇共 ${confirmedPaletteIds.length} 色`,
        ms: Math.round(performance.now() - tStep4),
      });
    } catch (err) {
      if (
        signal?.aborted ||
        err instanceof InvalidDecision ||
        err?.code === "INVALID_VISION_RESPONSE"
      )
        throw err;
      if (!firstUpstreamError) firstUpstreamError = err;
      degraded = true;
      const msg = safeErrMsg(err, "合簇定色超时或限流");
      partialWarning = `同屏合簇节点受限（${msg}），已保留调用前原稿`;
      emitStep({
        id: "palette_unify",
        index: 4,
        total: 5,
        label: "同屏比色卡合簇定色",
        status: "degraded",
        summary: partialWarning,
        ms: Math.round(performance.now() - tStep4),
      });
    } finally {
      sub.cleanup();
    }
  }

  // =========================================================================
  // Step 5: Micro-Tile <= 14x14 Structural Repair & Post-Guard (Conditional)
  // =========================================================================
  if (!step4Succeeded || !editable) {
    emitStep({
      id: "micro_repair",
      index: 5,
      total: 5,
      label: "微距切片精修五官细节",
      status: "skipped",
      summary:
        step4Succeeded && !editable
          ? "全盘只提议合色，保留原有占格"
          : "前序合簇降级，已保护当前检查点跳过微距补丁",
      ms: 0,
    });
  } else {
    const { windows, suspectMask } = plan;

    const elapsedMs = performance.now() - tPipelineStart;
    const remainingMs = budgets.totalMs - elapsedMs;

    if (windows.length === 0) {
      emitStep({
        id: "micro_repair",
        index: 5,
        total: 5,
        label: "微距切片精修五官细节",
        status: "skipped",
        summary: "全盘轮廓与细节已闭合清晰，无需微距修补",
        ms: 0,
      });
    } else if (remainingMs < budgets.step5MinRemainingMs) {
      degraded = true;
      partialWarning = "已达响应预算上限，保留调用前原稿";
      emitStep({
        id: "micro_repair",
        index: 5,
        total: 5,
        label: "微距切片精修五官细节",
        status: "degraded",
        summary: partialWarning,
        ms: 0,
      });
    } else {
      emitStep({
        id: "micro_repair",
        index: 5,
        total: 5,
        label: "微距切片精修五官细节",
        status: "running",
        summary: `正在放大核查 ${windows.length} 个局部微距切片…`,
        ms: 0,
      });
      const tStep5 = performance.now();
      const step5AllowedIds =
        allowedPaletteIds && allowedPaletteIds.length > 0
          ? allowedPaletteIds
          : confirmedPaletteIds;
      const step5PaletteMeta = step5AllowedIds
        .map((id) => ({ code: paletteCodes[id], hex: paletteHex[id] }))
        .filter((p) => p.code);
      const step5AllowedCodes = step5PaletteMeta.map((p) => p.code);

      const perWinBudget = Math.max(
        3_000,
        Math.floor(
          Math.min(budgets.step5Ms, remainingMs - 1_500) / windows.length,
        ),
      );
      let step5DegradedMsg = "";

      for (const win of windows) {
        if (signal?.aborted) break;
        const sub = makeChildTimeoutSignal(signal, perWinBudget);
        try {
          const comp = algo.renderMicroTileCompositeRgba({
            alignedRgba: wb.alignedRgba,
            alignedWidth: wb.alignedWidth,
            alignedHeight: wb.alignedHeight,
            grid: bestGrid,
            cols,
            rows,
            window: win,
            suspectMask,
            symmetry: { kind: triage.symmetry, axis: triage.symmetryAxis },
            confirmedPaletteIds: step5AllowedIds,
          });
          const compPngBytes = encodePngRgba(
            comp.rgba,
            comp.width,
            comp.height,
          );
          const hasMirrorRef = triage.symmetry === "bilateral_x";
          const rawPatch = await provider.analyze({
            singleAttempt: true,
            apiKey,
            model: resolvedVisionModel,
            prompt: buildMicroTilePrompt({
              scanKind,
              window: win,
              allowedPalette: step5PaletteMeta,
              hasMirrorRef,
              preserveOccupancy: Boolean(measured),
            }),
            image: { bytes: compPngBytes, mime: "image/png" },
            request,
            signal: sub.signal,
          });
          const cleanPatch = sanitizeVisionPatch(rawPatch, {
            rejectConflicts: true,
            patchLimit: 96,
            cols,
            rows,
            allowedCodes:
              step5AllowedCodes.length > 0 ? step5AllowedCodes : undefined,
          });
          if (cleanPatch.patches.length > 96) throw Error("微距格数超限");
          const winApplied = algo.applyMicroTilePatches({
            baseGrid: bestGrid,
            cols,
            rows,
            window: win,
            patches: cleanPatch.patches.filter(
              (c) =>
                baseGrid[(c.row - 1) * cols + c.col - 1] >= 0 &&
                c.mardCode &&
                c.mardCode !== "EMPTY",
            ),
            editable: suspectMask,
            allowedPaletteIds: step5AllowedIds,
            manualEmptyCells: wb.effectiveEmptySeeds,
            manualAnchors,
          });
          bestGrid = winApplied.grid;
          microPatchedCells += winApplied.appliedCount;
          anyAiStepSucceeded = true;
        } catch (err) {
          if (signal?.aborted) throw err;
          if (!firstUpstreamError) firstUpstreamError = err;
          degraded = true;
          step5DegradedMsg = safeErrMsg(err, "微距切片精修受限");
          break;
        } finally {
          sub.cleanup();
        }
      }

      if (step5DegradedMsg) {
        partialWarning = `微距精修部分跳过（${step5DegradedMsg}），已完整保住前序合簇定色成果`;
        emitStep({
          id: "micro_repair",
          index: 5,
          total: 5,
          label: "微距切片精修五官细节",
          status: "degraded",
          summary: partialWarning,
          ms: Math.round(performance.now() - tStep5),
        });
      } else {
        emitStep({
          id: "micro_repair",
          index: 5,
          total: 5,
          label: "微距切片精修五官细节",
          status: "done",
          summary:
            microPatchedCells > 0
              ? `核查 ${windows.length} 个微距窗口，精确修补 ${microPatchedCells} 格细节`
              : `核查 ${windows.length} 个微距窗口，确认原轮廓无需改动`,
          ms: Math.round(performance.now() - tStep5),
        });
      }
    }
  }

  // =========================================================================
  // Final Unconditional Post-Guard & Battle Report Assembly
  // =========================================================================
  if (!anyAiStepSucceeded && firstUpstreamError) {
    throw firstUpstreamError;
  }

  let finalGrid = protect(bestGrid);
  {
    const sets = new Map(),
      targetMembers = new Map();
    let incompatible = false;
    for (const cl of wb.clusters) {
      const ids = new Set();
      const group = body.scanEvidence.groups[cl.clusterId - 1];
      for (const [index, i] of cl.cellIndices.entries()) {
        const id = finalGrid[i];
        if (id !== baseGrid[i]) {
          const lab =
            group.trusted === true &&
            (!group.origin || group.origin === "measured") &&
            allowedPaletteIds.includes(id) &&
            algo.rgbToOklab(...algo.paletteRgb[id]);
          if (
            !lab ||
            Math.hypot(...lab.map((v, k) => v - cl.calibratedLab[k])) > 0.24 ||
            (group.cellRgb &&
              algo.oklabDistSq(algo.rgbToOklab(...group.cellRgb[index]), lab) >
                0.24 ** 2)
          )
            finalGrid[i] = baseGrid[i];
        }
        ids.add(finalGrid[i]);
      }
      sets.set(cl.clusterId, ids);
      for (const id of ids)
        if (id >= 0 && group.trusted === true) {
          const peers = targetMembers.get(id) ?? [];
          const cie = algo.rgbToCieLab(...group.corrected);
          if (
            peers.some(
              (p) =>
                (cl.initialPaletteId !== id || p.initial !== id) &&
                algo.ciede2000Lab(p.cie, cie) > 28,
            )
          ) {
            incompatible = true;
            degraded = true;
            partialWarning = "拟合并材料的实采组色差过大，已保留原稿";
          }
          peers.push({ cie, initial: cl.initialPaletteId });
          targetMembers.set(id, peers);
        }
    }
    if (incompatible) finalGrid = baseGrid.slice();
    // A lock or individual patch can undo a previously valid cluster split.
    if (
      separate.some(([a, b]) =>
        [...(sets.get(a) ?? [])].some(
          (id) =>
            sets.get(b)?.has(id) &&
            (wb.clusters[a - 1].initialPaletteId !== id ||
              wb.clusters[b - 1].initialPaletteId !== id),
        ),
      )
    ) {
      degraded = true;
      partialWarning = "最终分色冲突，已保留原稿";
      finalGrid = baseGrid.slice();
    }
    let changes = 0,
      beads = 0;
    for (let i = 0; i < nCells; i++) {
      if (baseGrid[i] >= 0) beads++;
      if (baseGrid[i] < 0 !== finalGrid[i] < 0) finalGrid[i] = baseGrid[i];
      if (finalGrid[i] !== baseGrid[i]) changes++;
    }
    if (changes > Math.max(4, beads * 0.35)) {
      degraded = true;
      partialWarning = "建议修改面积过大，已保留原稿";
      finalGrid = baseGrid.slice();
    }
  }

  const lockedCellSet = new Set(manualEmptyCells);
  for (const a of manualAnchors) {
    lockedCellSet.add(a.cellIndex);
  }

  // The reviewer cannot issue a patch, retry, or start a second round.
  let reviewIssues;
  let reviewRoundsUsed = 0;
  if (reviewEnabled && !degraded) {
    const started = performance.now();
    const budgetMs = Math.min(
      timeBudgets.reviewMs ?? 18_000,
      budgets.totalMs - (started - tPipelineStart) - 1_000,
    );
    const reportReview = (status, summary) =>
      emitStep({
        id: "review",
        index: 6,
        total: 6,
        label: "原图对照复核",
        status,
        summary,
        ms: Math.round(performance.now() - started),
      });
    if (budgetMs < 3_000 || !step4Succeeded || degraded) {
      degraded = true;
      partialWarning = "复核时间不足，保留调用前原稿";
      reportReview(
        "skipped",
        "前序服务受限或时间不足，已保留成稿，未额外调用复核",
      );
    } else {
      signal?.throwIfAborted();
      reportReview("running", "正在对照原照与最终图纸，标记待核对的位置");
      const sub = makeChildTimeoutSignal(signal, budgetMs);
      try {
        reviewRoundsUsed = 1;
        const raw = await provider.analyze({
          singleAttempt: true,
          apiKey,
          model: resolvedVisionModel,
          request,
          signal: sub.signal,
          prompt: reviewPrompt(cols, rows),
          image: makeReviewImage(algo, decodedOrig, finalGrid, cols, rows),
        });
        sub.signal.throwIfAborted();
        reviewIssues = parsePhotoReview(raw, cols, rows, lockedCellSet);

        reportReview(
          "done",
          `标出 ${reviewIssues.length} 处待核对位置，未修改成稿`,
        );
      } catch (err) {
        if (signal?.aborted) throw err;
        degraded = true;
        const message = "原图复核未完成，已保留调用前原稿";
        partialWarning = [partialWarning, message].filter(Boolean).join("；");
        reportReview("degraded", message);
      } finally {
        sub.cleanup();
      }
    }
  }

  for (const uc of correctorUncertainCells) {
    const cellIndex = (uc.row - 1) * cols + uc.col - 1;
    if (lockedCellSet.has(cellIndex)) continue;
    reviewIssues ??= [];
    if (!reviewIssues.some((r) => r.cellIndex === cellIndex))
      reviewIssues.push({ cellIndex, kind: "occluded" });
  }
  if (degraded) finalGrid = baseGrid.slice();
  const finalClusters = syncClustersWithFinalGrid(
    bestClusters,
    finalGrid,
    paletteCodes,
    paletteHex,
    lockedCellSet,
  );
  const finalPaletteIds = [...new Set(finalClusters.map((c) => c.paletteId))];
  for (const a of manualAnchors) {
    if (!finalPaletteIds.includes(a.paletteId))
      finalPaletteIds.push(a.paletteId);
  }

  const originForScore = baseGrid ?? wb.step3Grid;
  const scoreBefore = craftScore(originForScore, cols, rows).total;
  const scoreAfter = craftScore(finalGrid, cols, rows).total;

  const reportParts = [];

  if (totalIgnoredCleared > 0) {
    reportParts.push(`剔除 ${totalIgnoredCleared} 格边缘干扰`);
  }
  if (mergedClusterGroups > 0) {
    reportParts.push(`合并 ${mergedClusterGroups} 组阴影同色区`);
  }
  if (recoloredClusters > 0) {
    reportParts.push(`校准 ${recoloredClusters} 簇色号`);
  }
  if (microPatchedCells > 0) {
    reportParts.push(`微距精修 ${microPatchedCells} 格细节`);
  }
  const changed = finalGrid.reduce(
    (n, id, i) => n + Number(id !== originForScore[i]),
    0,
  );
  const summary = guarded
    ? `局部精修实际调整 ${changed} 格，范围外保留原稿`
    : reportParts.length
      ? "已" + reportParts.join("、")
      : `已完成 ${finalClusters.length} 簇同屏比色核验（共 ${finalPaletteIds.length} 色）`;

  return {
    draftRevision: body.draftRevision,
    type: "result",
    ok: true,
    degraded,
    partialWarning,
    cols,
    rows,
    grid: finalGrid,
    keepSeparate: separate,
    reviewIssues,
    reviewRoundsUsed,
    lowConfidenceCells: wb.lowConfidenceCells.filter(
      (i) =>
        !lockedCellSet.has(i) &&
        (!editable || editable[i]) &&
        finalGrid[i] === wb.step3Grid[i],
    ),
    confirmedPaletteIds: finalPaletteIds,
    clusters: finalClusters,
    analysis: {
      subjectBox: triage.subjectBox,
      estimatedCols: triage.estimatedCols ?? cols,
      estimatedRows: triage.estimatedRows ?? rows,
      estimatedColorCount: triage.estimatedColorCount,
      backgroundType: triage.backgroundType,
      lightingCast: triage.lightingCast,
      dominantColors: triage.dominantColors,
      watermarkRegions: triage.watermarkRegions,
      ignoreRegions: triage.ignoreRegions,
      confidence: triage.confidence,
    },
    stats: {
      ignoredCellsCleared: totalIgnoredCleared,
      mergedClusterGroups,
      recoloredClusters,
      microPatchedCells,
      reviewRoundsUsed,
      scoreBefore,
      scoreAfter,
    },
    steps,
    summary,
  };
}
