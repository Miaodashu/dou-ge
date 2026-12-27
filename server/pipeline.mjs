// 5-Step Backend AI Orchestration Pipeline (`POST /api/studio/pipeline`):
//   Step 1: Triage & Scene Masking (VLM)
//   Step 2: Intrinsic Photometric Cleanse (Image-Edit, conditional + 4-metric gate)
//   Step 3: Subpixel Lattice & Set-of-Mark Superpixel Workbench (Deterministic Math)
//   Step 4: Swatch-Grounded Palette & Shadow Unification (VLM + Anti-Wipeout/ΔLab Gates)
//   Step 5: Micro-Tile <= 14x14 Structural Repair & Post-Guard (VLM + Protected Cells)
import { performance } from "node:perf_hooks";
import { loadPipelineAlgorithm } from "./algorithm-bridge.mjs";
import { decodeImageBytesRgba, encodePngRgba } from "./png-codec.mjs";
import {
  MARD_CODES,
  parseFirstValidJsonObject,
  sanitizeVisionAnalysis,
  sanitizeVisionPatch,
} from "./providers.mjs";
import { redactSecrets } from "./security.mjs";

const ZERO_QUOTA_MSG_RE = /无可用额度|配额为\s*0|余额不足|未开通计费/;

function cleanText(v, max = 40) {
  return typeof v === "string"
    ? v
        .replace(/[<>]/g, "")
        .trim()
        .slice(0, max)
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

  return {
    ...base,
    subjectSummary: cleanText(src.subjectSummary, 32),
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

export function buildPhotometricCleansePrompt(triage, scanKind) {
  const issues = [];
  if (triage?.contamination?.heavyGlare) issues.push("镜面高光反光白斑");
  if (triage?.contamination?.heavyShadow) issues.push("手部或手机投射阴影暗区");
  if (triage?.contamination?.severeMelt) issues.push("过熨表面局部反光糊影");
  if (triage?.watermarkRegions?.length) issues.push("半透明平台文字水印");
  const issueDesc = issues.length ? issues.join("、") : "局部高光与阴影偏色";
  const surface =
    scanKind === "ironed_piece" ? "已熨烫拼豆成品实拍图" : "拼豆钉板半成品实拍图";

  const prompt = [
    `对这张正交俯拍${surface}执行严格的原位光学去反光与去阴影净化还原。`,
    "硬性几何铁律：100% 保持原图的长宽比、画面边界、每一颗拼豆的原像素中心位置、尺寸、孔洞与阵列几何完全不变！严禁移动、增删、缩放或重排任何一颗拼豆，严禁画网格线或标尺，严禁重画角色造型或美化改风格。",
    `仅消除画面中的${issueDesc}，将受阴影笼罩或高光泛白的塑料拼豆还原为垂直均匀漫射柔光照明下的真实本征塑料色彩。`,
  ].join("");

  const negativePrompt =
    "重绘角色，改变构图，缩放，裁剪，白边，边框，网格线，标尺，增删拼豆，改变豆子位置，改变行列密度，插画化，动漫化，3D渲染，文字，水印，镜面高光白斑，手影，暗角。";

  return { prompt, negativePrompt, strength: 0.3 };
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
    .slice(0, 32)
    .map((c) => {
      const cands = c.topCandidates.map((t) => `${t.code}:${t.hex}`).join(",");
      return `#${c.clusterId}(${c.cellCount}格,区=${c.zone}${c.touchBorder ? ",贴边" : ""},初筛=${c.initialCode},Top5=[${cands}])`;
    })
    .join("；");

  return [
    "你是拼豆同屏比色定号与跨光影合簇主脑。请对照图 1（实拍图）与图 2（左：#1..#K 连通色簇编号地图；右：每簇实拍采样色块 vs Top-5 MARD 标准真实 RGB 色块比色表），只输出严格合法的 JSON 对象，不要输出解释文字。",
    kindText,
    `当前盘面 ${cols} 列 × ${rows} 行，共凝聚为 ${clusters.length} 个编号色簇：${clusterLines}。`,
    whitelistLine,
    "三大任务：",
    "1) emptyClusterIds：仅将漏网的贴边手指、镊子或桌面背景杂物色簇编号标入 emptyClusterIds（严禁擦除图案主体内部色簇！）；",
    "2) merges：找出因手影、明暗渐变或反光被拆成不同编号、但在图案语义上属于同一种塑料拼豆的色簇组（如受光左脸与背光右脸），合并并选定统一 mardCode；",
    "3) assignments：结合原图冷暖光与图 2 右侧真实 MARD 标准色块，为其余需要纠偏的色簇拍板选定准确 mardCode；并标出最多 2 个因反光/缺豆导致五官或细描边破损的微距窗口 focusWindows（1-based colStart, rowStart, cols<=14, rows<=14；若全盘已完整清晰则填 []）。",
    'JSON 格式：{"emptyClusterIds":[整数],"merges":[{"clusterIds":[整数,整数],"mardCode":"MARD色号","reason":"简述"}],"assignments":[{"clusterId":整数,"mardCode":"MARD色号"}],"focusWindows":[{"colStart":整数,"rowStart":整数,"cols":整数,"rows":整数,"reason":"简述"}],"note":"总结"}',
  ].join("\n");
}

export function sanitizeClusterDecisions(
  raw,
  { maxClusterId = 32, cols = 128, rows = 128, allowedCodes } = {},
) {
  let parsed = raw;
  if (typeof raw === "string") {
    const clean = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/i, "");
    const extracted = parseFirstValidJsonObject(clean);
    if (!extracted.found) {
      throw new Error("Step 4 合簇定色返回了无法解析的内容");
    }
    parsed = extracted.value;
  }
  const obj =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};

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
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= maxClusterId ? n : null;
  };

  const emptyClusterIds = [];
  if (Array.isArray(obj.emptyClusterIds)) {
    for (const item of obj.emptyClusterIds.slice(0, 32)) {
      const id = validCid(item);
      if (id !== null && !emptyClusterIds.includes(id)) emptyClusterIds.push(id);
    }
  }

  const merges = [];
  if (Array.isArray(obj.merges)) {
    for (const m of obj.merges.slice(0, 24)) {
      if (!m || typeof m !== "object" || !Array.isArray(m.clusterIds)) continue;
      const code = validCode(m.mardCode);
      if (!code) continue;
      const ids = [];
      for (const rawId of m.clusterIds.slice(0, 16)) {
        const id = validCid(rawId);
        if (id !== null && !ids.includes(id)) ids.push(id);
      }
      if (ids.length >= 1) {
        merges.push({
          clusterIds: ids,
          mardCode: code,
          reason: cleanText(m.reason, 32),
        });
      }
    }
  }

  const assignments = [];
  if (Array.isArray(obj.assignments)) {
    for (const a of obj.assignments.slice(0, 32)) {
      if (!a || typeof a !== "object") continue;
      const id = validCid(a.clusterId);
      const code = validCode(a.mardCode);
      if (id !== null && code) {
        assignments.push({ clusterId: id, mardCode: code });
      }
    }
  }

  const focusWindows = [];
  if (Array.isArray(obj.focusWindows)) {
    for (const fw of obj.focusWindows.slice(0, 3)) {
      if (!fw || typeof fw !== "object") continue;
      const wCols = Math.max(6, Math.min(14, cols, Math.round(Number(fw.cols) || 12)));
      const wRows = Math.max(6, Math.min(14, rows, Math.round(Number(fw.rows) || 12)));
      const colStart = Math.max(
        1,
        Math.min(cols - wCols + 1, Math.round(Number(fw.colStart) || 1)),
      );
      const rowStart = Math.max(
        1,
        Math.min(rows - wRows + 1, Math.round(Number(fw.rowStart) || 1)),
      );
      focusWindows.push({
        colStart,
        rowStart,
        cols: wCols,
        rows: wRows,
        reason: cleanText(fw.reason, 28),
      });
    }
  }

  return {
    emptyClusterIds,
    merges,
    assignments,
    focusWindows,
    note: cleanText(obj.note, 64),
  };
}

export function buildMicroTilePrompt({
  scanKind,
  window: win,
  allowedPalette = [],
  hasMirrorRef = false,
}) {
  const cEnd = win.colStart + win.cols - 1;
  const rEnd = win.rowStart + win.rows - 1;
  const mirrorNote = hasMirrorRef
    ? "面板 3（3:MIRROR-REF）为水平对称侧实拍镜像参考，可用于核对被反光遮挡的对称五官或轮廓。"
    : "";
  const paletteStr = allowedPalette
    .slice(0, 32)
    .map((p) => `${p.code}(${p.hex})`)
    .join("、");

  return [
    `你是拼豆微距五官与断线修补专家。请观察这张高清微距多联图（面板 1:PHOTO 为列 ${win.colStart}..${cEnd}、行 ${win.rowStart}..${rEnd} 的放大实拍局部；面板 2:DRAFT 为当前豆稿与青色可疑框；底部为本作品已确认色卡条），只输出严格合法的 JSON 对象。`,
    scanKind === "ironed_piece"
      ? "实拍为熨烫成品，请辨认微孔与色块边界。"
      : "实拍为钉板半成品，空钉柱填 EMPTY。",
    mirrorNote,
    `严格坐标范围：col 只能取 ${win.colStart}..${cEnd}，row 只能取 ${win.rowStart}..${rEnd}（与面板四周边框标尺数字完全一致）。`,
    paletteStr
      ? `可用色号白名单（只能选此列表色号或填 EMPTY）：${paletteStr}。`
      : "请使用标准 MARD 色号或 EMPTY。",
    "仅输出确实漏豆、断线或错色的格子补丁（最多 48 格），已准确的格子不要输出。",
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
  const timer = setTimeout(() => ctrl.abort(new Error("STEP_TIMEOUT")), timeoutMs);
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

export async function runStudioPipeline({
  body,
  warpedImg,
  apiKey,
  provider,
  resolvedModel,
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
    step2Ms: timeBudgets.step2Ms ?? 38_000,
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
  const scanKind = body.scanKind === "ironed_piece" ? "ironed_piece" : "pegboard_wip";
  const lockDimensions = body.lockDimensions !== false;
  const nCells = cols * rows;

  const baseGrid =
    Array.isArray(body.baseGrid) && body.baseGrid.length === nCells
      ? body.baseGrid.map((v) =>
          typeof v === "number" && Number.isInteger(v) && v >= 0 && v < paletteCodes.length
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
    ? body.manualInpaintRegions.slice(0, 16).map(cleanNormalizedBox).filter(Boolean)
    : [];

  const steps = [];
  const emitStep = (stepObj) => {
    const idx = steps.findIndex((s) => s.id === stepObj.id);
    if (idx >= 0) steps[idx] = stepObj;
    else steps.push(stepObj);
    onEvent?.({ type: "step", step: stepObj });
  };

  const caps = provider.capabilities(resolvedModel);
  const hasImageEditModel = Boolean(
    !provider.visionOnly &&
      resolvedModel &&
      caps.imageGenerate !== false &&
      caps.referenceImage === true,
  );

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
  let step1Succeeded = false;
  let step1FailureErr = null;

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
        apiKey,
        model: resolvedVisionModel,
        prompt: buildTriagePrompt({ scanKind, cols, rows, lockDimensions }),
        image: warpedImg,
        request,
        signal: sub.signal,
      });
      triage = sanitizeTriageOutput(rawTriage);
      step1Succeeded = true;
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
    } catch (err) {
      if (signal?.aborted) throw err;
      const st = err?.status;
      const isZeroQuota =
        st === 402 || (st === 429 && ZERO_QUOTA_MSG_RE.test(String(err?.message)));
      if (st === 401 || isZeroQuota) {
        throw err;
      }
      step1FailureErr = err;
      if (!firstUpstreamError) firstUpstreamError = err;
      degraded = true;
      const msg = safeErrMsg(err, "场景初诊超时");
      partialWarning = msg;
      emitStep({
        id: "triage",
        index: 1,
        total: 5,
        label: "识别主体与手影干扰区",
        status: "degraded",
        summary: `初诊降级（${msg}），直接进入确定性锁格与比色台`,
        ms: Math.round(performance.now() - tStep1),
      });
    } finally {
      sub.cleanup();
    }
  }

  // =========================================================================
  // Step 2: Intrinsic Photometric Cleanse (Conditional Image-Edit + Hard Gate)
  // =========================================================================
  let activeRgba = decodedOrig.rgba;
  const origW = decodedOrig.width;
  const origH = decodedOrig.height;
  let activeImageForVlm =
    warpedImg.mime === "image/png"
      ? warpedImg
      : { bytes: encodePngRgba(origW ? activeRgba : decodedOrig.rgba, origW, origH), mime: "image/png" };
  let step2Accepted = false;

  const needsCleanse = Boolean(
    step1Succeeded &&
      (triage.contamination.heavyGlare ||
        triage.contamination.heavyShadow ||
        triage.contamination.severeMelt),
  );
  const shouldRunStep2 =
    needsCleanse && body.enablePhotometricCleanse !== false && hasImageEditModel;

  if (!shouldRunStep2) {
    const skipReason = !hasImageEditModel
      ? "当前为纯视觉推理模式，零开销直通亚像素比色台"
      : body.enablePhotometricCleanse === false
        ? "已按设置跳过前置生图净化"
        : "未检出重度镜面反光或重阴影，自动跳过生图省时省费";
    emitStep({
      id: "cleanse",
      index: 2,
      total: 5,
      label: "原位光学去反光净化",
      status: "skipped",
      summary: skipReason,
      ms: 0,
    });
  } else {
    emitStep({
      id: "cleanse",
      index: 2,
      total: 5,
      label: "原位光学去反光净化",
      status: "running",
      summary: `正在调用 ${resolvedModel} 执行原位去光影还原…`,
      ms: 0,
    });
    const tStep2 = performance.now();
    const sub = makeChildTimeoutSignal(signal, budgets.step2Ms);
    try {
      const cleanseSpec = buildPhotometricCleansePrompt(triage, scanKind);
      const effectivePrompt = caps.negativePrompt
        ? cleanseSpec.prompt
        : `${cleanseSpec.prompt}\n避免出现：${cleanseSpec.negativePrompt}`;
      const genOut = await provider.generate({
        apiKey,
        model: resolvedModel,
        prompt: effectivePrompt,
        negativePrompt: caps.negativePrompt ? cleanseSpec.negativePrompt : undefined,
        strength: cleanseSpec.strength,
        reference: {
          bytes: warpedImg.bytes,
          mime: warpedImg.mime,
          ext: warpedImg.mime.split("/")[1] || "png",
        },
        transparent: false,
        request,
        signal: sub.signal,
        allowTinyTestStub: false,
      });
      const genBytes = Buffer.from(genOut.base64, "base64");
      const decodedClean = await decodeImageBytesRgba(
        genBytes,
        genOut.mime,
        decodeOptions,
      );
      if (!decodedClean.ok) {
        emitStep({
          id: "cleanse",
          index: 2,
          total: 5,
          label: "原位光学去反光净化",
          status: "fallback",
          summary: "当前运行环境不支持解码非 PNG 生图格式，已无损回退原图",
          ms: Math.round(performance.now() - tStep2),
        });
      } else {
        const gate = algo.verifyPhotometricCleanseGate(
          decodedOrig.rgba,
          origW,
          origH,
          decodedClean.rgba,
          decodedClean.width,
          decodedClean.height,
          cols,
          rows,
          {
            scanKind,
            subjectBox: triage.subjectBox ?? undefined,
            watermarkRegions: [
              ...triage.watermarkRegions,
              ...manualInpaintRegions,
            ],
            glareRegions: triage.contamination.glareRegions,
            ignoreRegions: triage.ignoreRegions,
          },
        );
        if (gate.accepted) {
          activeRgba = gate.resampledRgba;
          activeImageForVlm = {
            bytes: encodePngRgba(activeRgba, origW, origH),
            mime: "image/png",
          };
          step2Accepted = true;
          anyAiStepSucceeded = true;
          emitStep({
            id: "cleanse",
            index: 2,
            total: 5,
            label: "原位光学去反光净化",
            status: "done",
            summary: `通过四重几何保真门控（相关性 ${(gate.edgeCorr * 100).toFixed(0)}% · 轮廓 IoU ${(gate.silhouetteIoU * 100).toFixed(0)}%）`,
            ms: Math.round(performance.now() - tStep2),
          });
        } else {
          emitStep({
            id: "cleanse",
            index: 2,
            total: 5,
            label: "原位光学去反光净化",
            status: "fallback",
            summary: gate.reason || "生图几何一致性未达标，已无损回退拉直原图",
            ms: Math.round(performance.now() - tStep2),
          });
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      if (!firstUpstreamError) firstUpstreamError = err;
      const msg = safeErrMsg(err, "光学净化未生效");
      emitStep({
        id: "cleanse",
        index: 2,
        total: 5,
        label: "原位光学去反光净化",
        status: "fallback",
        summary: `生图跳过（${msg}），已无损回退拉直原图继续精修`,
        ms: Math.round(performance.now() - tStep2),
      });
    } finally {
      sub.cleanup();
    }
  }

  // =========================================================================
  // Step 3: Subpixel Lattice & Set-of-Mark Superpixel Workbench (Deterministic)
  // =========================================================================
  emitStep({
    id: "workbench",
    index: 3,
    total: 5,
    label: "亚像素锁格与同屏比色台",
    status: "running",
    summary: "正在执行亚像素锁相、黑场去雾与连通色簇凝聚…",
    ms: 0,
  });
  const tStep3 = performance.now();
  const mergedWatermarks = [
    ...triage.watermarkRegions,
    ...manualInpaintRegions,
  ];
  const wb = algo.buildSuperpixelWorkbench(
    activeRgba,
    origW,
    origH,
    cols,
    rows,
    {
      scanKind,
      emptySensitivity:
        typeof body.emptySensitivity === "number" ? body.emptySensitivity : 50,
      shadingCompensation: body.shadingCompensation !== false,
      allowedPaletteIds,
      estimatedColorCount: triage.estimatedColorCount ?? undefined,
      backgroundType:
        triage.backgroundType !== "unknown" ? triage.backgroundType : undefined,
      subjectBox: triage.subjectBox ?? undefined,
      ignoreRegions: triage.ignoreRegions,
      watermarkRegions: mergedWatermarks,
      glareRegions: triage.contamination.glareRegions,
      dominantColors: triage.dominantColors,
      lightingCast: triage.lightingCast,
      baseGrid: baseGrid ?? undefined,
      manualEmptyCells,
      manualAnchors,
    },
  );
  const workbenchPngBytes = encodePngRgba(
    wb.workbenchRgba,
    wb.workbenchWidth,
    wb.workbenchHeight,
  );

  // Checkpoint 1: Step 3 deterministic grid & clusters
  let bestGrid = wb.step3Grid.slice();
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
  let confirmedPaletteIds = [
    ...new Set(bestClusters.map((c) => c.paletteId)),
  ];
  let totalIgnoredCleared = wb.ignoredCellsCleared;
  let mergedClusterGroups = 0;
  let recoloredClusters = 0;
  let microPatchedCells = 0;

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
  let focusWindows = [];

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
        apiKey,
        model: resolvedVisionModel,
        prompt: buildClusterUnifyPrompt({
          scanKind,
          cols,
          rows,
          clusters: wb.clusters,
          allowedPalette: allowedPaletteMeta,
        }),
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
      const applied = algo.applyClusterDecisions(wb, decisions, {
        allowedPaletteIds,
        manualEmptyCells,
        manualAnchors,
      });
      bestGrid = applied.grid;
      bestClusters = applied.clusters;
      confirmedPaletteIds = applied.confirmedPaletteIds;
      totalIgnoredCleared += applied.erasedBeadCount;
      mergedClusterGroups = applied.mergedGroupCount;
      recoloredClusters = applied.recoloredClusterCount;
      focusWindows = decisions.focusWindows;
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
      if (signal?.aborted) throw err;
      if (!firstUpstreamError) firstUpstreamError = err;
      // If neither Step 1 nor Step 2 succeeded AND Step 4 also failed, surface
      // the upstream error honestly rather than returning an unimproved scan.
      if (!step1Succeeded && !step2Accepted) {
        throw step1FailureErr ?? err;
      }
      degraded = true;
      const msg = safeErrMsg(err, "合簇定色超时或限流");
      partialWarning = `同屏合簇节点受限（${msg}），已保留前序锁格与去污结果`;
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
  if (!step4Succeeded) {
    emitStep({
      id: "micro_repair",
      index: 5,
      total: 5,
      label: "微距切片精修五官细节",
      status: "skipped",
      summary: "前序合簇降级，已保护当前检查点跳过微距补丁",
      ms: 0,
    });
  } else {
    const { windows, suspectMask } = algo.selectMicroTileWindows({
      grid: bestGrid,
      cols,
      rows,
      lowConfidenceCells: wb.lowConfidenceCells,
      focusWindows,
      watermarkRegions: mergedWatermarks,
      glareRegions: triage.contamination.glareRegions,
      manualEmptyCells: wb.effectiveEmptySeeds,
      manualAnchors,
      maxWindows: 2,
      maxSide: 14,
    });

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
      partialWarning = "已达安全响应预算上限，完整保留前序合簇定色成果";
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
        Math.floor(Math.min(budgets.step5Ms, remainingMs - 1_500) / windows.length),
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
          const compPngBytes = encodePngRgba(comp.rgba, comp.width, comp.height);
          const hasMirrorRef = triage.symmetry === "bilateral_x";
          const rawPatch = await provider.analyze({
            apiKey,
            model: resolvedVisionModel,
            prompt: buildMicroTilePrompt({
              scanKind,
              window: win,
              allowedPalette: step5PaletteMeta,
              hasMirrorRef,
            }),
            image: { bytes: compPngBytes, mime: "image/png" },
            request,
            signal: sub.signal,
          });
          const cleanPatch = sanitizeVisionPatch(rawPatch, {
            cols,
            rows,
            allowedCodes:
              step5AllowedCodes.length > 0 ? step5AllowedCodes : undefined,
          });
          const winApplied = algo.applyMicroTilePatches({
            baseGrid: bestGrid,
            cols,
            rows,
            window: win,
            patches: cleanPatch.patches,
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

  const finalGrid = enforceProtectedCells(bestGrid, {
    baseGrid: baseGrid ?? wb.step3Grid,
    cols,
    rows,
    manualEmptyCells,
    manualAnchors,
  });

  const lockedCellSet = new Set(manualEmptyCells);
  for (const a of manualAnchors) {
    lockedCellSet.add(a.cellIndex);
  }
  const finalClusters = syncClustersWithFinalGrid(
    bestClusters,
    finalGrid,
    paletteCodes,
    paletteHex,
    lockedCellSet,
  );
  const finalPaletteIds = [...new Set(finalClusters.map((c) => c.paletteId))];
  for (const a of manualAnchors) {
    if (!finalPaletteIds.includes(a.paletteId)) finalPaletteIds.push(a.paletteId);
  }

  const originForScore = baseGrid ?? wb.step3Grid;
  const scoreBefore = craftScore(originForScore, cols, rows).total;
  const scoreAfter = craftScore(finalGrid, cols, rows).total;

  const reportParts = [];
  if (step2Accepted) reportParts.push("完成原位去反光净化");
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
  const summary = reportParts.length
    ? "已" + reportParts.join("、")
    : `已完成 ${finalClusters.length} 簇同屏比色核验（共 ${finalPaletteIds.length} 色）`;

  return {
    type: "result",
    ok: true,
    degraded,
    partialWarning,
    cols,
    rows,
    grid: finalGrid,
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
      scoreBefore,
      scoreAfter,
    },
    steps,
    summary,
  };
}
