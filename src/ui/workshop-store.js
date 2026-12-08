import { signal } from "../runtime/signal.js";
import { getBuiltinPresetFrameworks } from "../kernel/rphub-prompts.js";

function fnvHash(str = "") {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export function mergePersistedFrameworksWithBuiltins(savedFws, builtinFws, savedMeta = null) {
  if (!Array.isArray(savedFws) || !savedFws.length) {
    const hashes = {};
    for (const fw of builtinFws) {
      for (const it of fw.items || []) if (it?.id) hashes[`${fw.id}:${it.id}`] = fnvHash(it.content);
    }
    return { frameworks: structuredClone(builtinFws), changed: false, meta: { v: 1, hashes, seededIds: Object.keys(hashes) } };
  }
  const prevHashes = savedMeta?.hashes || null;
  const prevSeeded = new Set(Array.isArray(savedMeta?.seededIds) ? savedMeta.seededIds : []);
  const nextHashes = { ...(prevHashes || {}) };
  const nextSeeded = new Set(prevSeeded);
  let changed = false;
  const merged = structuredClone(savedFws);

  for (const bFw of builtinFws) {
    let targetFw = merged.find((f) => f && f.id === bFw.id);
    if (!targetFw) {
      if (!prevSeeded.has(`fw:${bFw.id}`)) {
        merged.push(structuredClone(bFw));
        nextSeeded.add(`fw:${bFw.id}`);
        for (const it of bFw.items || []) {
          if (it?.id) {
            nextHashes[`${bFw.id}:${it.id}`] = fnvHash(it.content);
            nextSeeded.add(`${bFw.id}:${it.id}`);
          }
        }
        changed = true;
      }
      continue;
    }
    nextSeeded.add(`fw:${bFw.id}`);
    if (!Array.isArray(targetFw.items)) targetFw.items = [];
    for (let idx = 0; idx < (bFw.items || []).length; idx++) {
      const bItem = bFw.items[idx];
      if (!bItem?.id) continue;
      const hKey = `${bFw.id}:${bItem.id}`;
      const newHash = fnvHash(bItem.content);
      const existingItem = targetFw.items.find((x) => x && x.id === bItem.id);
      if (!existingItem) {
        if (!prevSeeded.has(hKey)) {
          const insAt = Math.min(idx, targetFw.items.length);
          targetFw.items.splice(insAt, 0, structuredClone(bItem));
          nextHashes[hKey] = newHash;
          nextSeeded.add(hKey);
          changed = true;
        }
      } else {
        nextSeeded.add(hKey);
        const curHash = fnvHash(existingItem.content);
        if (prevHashes && prevHashes[hKey] && curHash === prevHashes[hKey] && curHash !== newHash) {
          existingItem.name = bItem.name;
          existingItem.content = bItem.content;
          existingItem.target = bItem.target;
          nextHashes[hKey] = newHash;
          changed = true;
        } else if (!prevHashes && curHash === newHash) {
          nextHashes[hKey] = newHash;
        }
      }
    }
  }
  return { frameworks: merged, changed, meta: { v: 1, hashes: nextHashes, seededIds: [...nextSeeded] } };
}

export function getGreetingText(cardData, idx = 0) {
  const i = Math.max(0, Number(idx) || 0);
  if (i === 0) return String(cardData?.first_mes || "");
  const alts = Array.isArray(cardData?.alternate_greetings) ? cardData.alternate_greetings : [];
  return String(alts[i - 1] ?? "");
}

export function addAlternateGreeting(cardData, initialText = "") {
  const alts = Array.isArray(cardData?.alternate_greetings) ? cardData.alternate_greetings.map((g) => String(g ?? "")) : [];
  const nextAlts = [...alts, String(initialText ?? "")];
  return { alternate_greetings: nextAlts, nextIdx: nextAlts.length };
}

export function promoteGreetingToPrimary(cardData, idx) {
  const i = Math.max(0, Number(idx) || 0);
  const alts = Array.isArray(cardData?.alternate_greetings) ? cardData.alternate_greetings.map((g) => String(g ?? "")) : [];
  if (i <= 0 || i > alts.length) return null;
  const prevPrimary = String(cardData?.first_mes || "");
  const nextPrimary = String(alts[i - 1] ?? "");
  const nextAlts = alts.slice();
  nextAlts[i - 1] = prevPrimary;
  return { first_mes: nextPrimary, alternate_greetings: nextAlts, nextIdx: 0 };
}

export function deleteAlternateGreeting(cardData, idx) {
  const i = Math.max(0, Number(idx) || 0);
  const alts = Array.isArray(cardData?.alternate_greetings) ? cardData.alternate_greetings.map((g) => String(g ?? "")) : [];
  if (i <= 0 || i > alts.length) return null;
  const nextAlts = alts.filter((_, k) => k !== i - 1);
  return { alternate_greetings: nextAlts, nextIdx: Math.min(i, nextAlts.length) };
}

export function createWorkshopStore({ kernel, aiConfigSignal }) {
  const metaList = signal([]);
  const activeId = signal(null);
  const activeCard = signal(null);
  const activeTab = signal("basic");
  const activeStab = signal("api");
  const mode = signal("create");
  const drawerOpen = signal(false);
  const filterText = signal("");
  const pendingDiffs = signal([]);
  const diffTargets = signal(new Set());
  const theme = signal("light");
  const apiStatus = signal("");
  const wiFilter = signal(new Set());
  const rxFilter = signal(new Set());
  const wiPage = signal(1);
  const rxPage = signal(1);
  const customWiPageSize = signal("");
  const customRxPageSize = signal("");
  const viewportTick = signal(0);
  const editingWiIndex = signal(-1);
  const editingRxIndex = signal(-1);
  const editingUiIndex = signal(-1);
  const activeGreetingIdx = signal(0);
  const cardOrderSignal = signal([]);

  // Shared cross-domain settings signals (eliminates duplicated let naiMode / frameworks / profiles across files)
  const naiMode = signal("canary");
  const frameworks = signal(getBuiltinPresetFrameworks());
  const activeFwId = signal("fw_default");
  const extPrompts = signal([
    { id: "ext_1", name: "默认角色关键词提取", enabled: true, content: "提取角色的外貌、服饰、氛围与画风标签，输出英文逗号分隔 Danbooru 标签。" },
  ]);
  const profiles = signal([
    { id: "prof_default", name: "默认配置", ai: null, naiMode: "canary" },
  ]);
  const activeProfileId = signal("prof_default");

  const actionHandlers = new Map();
  const pendingFieldPatch = new Map();
  let commitTimer = null;
  let pendingCardId = null;
  let selectCardToken = 0;
  let toastFn = () => {};

  async function hydratePersistedStore() {
    const [savedTheme, savedWiSize, savedRxSize, savedOrder, savedNaiMode, savedFws, savedFwId, savedFwMeta, savedExts, savedProfs] = await Promise.all([
      kernel.kv.get("ui", "theme").catch(() => null),
      kernel.kv.get("ui", "wiPageSize").catch(() => null),
      kernel.kv.get("ui", "rxPageSize").catch(() => null),
      kernel.kv.get("ui", "card_order").catch(() => null),
      kernel.kv.get("image", "nai_mode").catch(() => null),
      kernel.kv.get("presets", "frameworks").catch(() => null),
      kernel.kv.get("presets", "active_fw_id").catch(() => null),
      kernel.kv.get("presets", "builtin_fw_meta_v1").catch(() => null),
      kernel.kv.get("presets", "ext_prompts").catch(() => null),
      kernel.kv.get("profiles", "list").catch(() => null),
    ]);
    if (savedTheme === "dark" || savedTheme === "light") theme.set(savedTheme);
    if (savedWiSize) customWiPageSize.set(String(savedWiSize));
    if (savedRxSize) customRxPageSize.set(String(savedRxSize));
    if (Array.isArray(savedOrder) && savedOrder.length) cardOrderSignal.set(savedOrder);
    if (savedNaiMode === "canary" || savedNaiMode === "rphub") naiMode.set(savedNaiMode);
    const builtinFws = getBuiltinPresetFrameworks();
    if (Array.isArray(savedFws) && savedFws.length) {
      const merged = mergePersistedFrameworksWithBuiltins(savedFws, builtinFws, savedFwMeta);
      frameworks.set(merged.frameworks);
      if (savedFwId && merged.frameworks.some((f) => f.id === savedFwId)) activeFwId.set(savedFwId);
      else activeFwId.set(merged.frameworks[0].id);
      if (merged.changed || !savedFwMeta) {
        await kernel.kv.set("presets", "frameworks", merged.frameworks).catch(() => {});
        await kernel.kv.set("presets", "builtin_fw_meta_v1", merged.meta).catch(() => {});
      }
    } else if (!savedFwMeta) {
      const initMeta = mergePersistedFrameworksWithBuiltins(null, builtinFws, null).meta;
      await kernel.kv.set("presets", "builtin_fw_meta_v1", initMeta).catch(() => {});
    }
    if (Array.isArray(savedExts) && savedExts.length) extPrompts.set(savedExts);
    if (Array.isArray(savedProfs) && savedProfs.length) profiles.set(savedProfs);
  }

  async function flushPendingFieldCommit() {
    clearTimeout(commitTimer);
    commitTimer = null;
    const targetId = pendingCardId;
    if (!targetId || !pendingFieldPatch.size) {
      pendingCardId = null;
      pendingFieldPatch.clear();
      return null;
    }
    const ops = [...pendingFieldPatch.entries()].map(([field, value]) => ({ type: "field", field, value }));
    pendingFieldPatch.clear();
    pendingCardId = null;
    try {
      const res = await kernel.cards.mutate(targetId, ops, { reason: "edit", actor: "host", skipSnapshot: true });
      if (res?.card) {
        if (activeId.peek() === targetId) activeCard.set(res.card);
        metaList.set(await kernel.cards.listMeta());
      }
      return res?.card || null;
    } catch (err) {
      if (!pendingCardId || pendingCardId === targetId) {
        pendingCardId = targetId;
        for (const op of ops) {
          if (!pendingFieldPatch.has(op.field)) pendingFieldPatch.set(op.field, op.value);
        }
      }
      toastFn(err?.message || "保存失败", "error");
      return null;
    }
  }

  function queueFieldCommit(field, value) {
    const curId = activeId.peek();
    if (!curId) return;
    if (pendingCardId && pendingCardId !== curId) flushPendingFieldCommit();
    pendingCardId = curId;
    pendingFieldPatch.set(field, value);
    clearTimeout(commitTimer);
    commitTimer = setTimeout(() => { flushPendingFieldCommit(); }, 260);
  }

  async function mutateActiveCard(ops, { reason = "mutate", skipSnapshot, toastMsg = "", targetCardId = null } = {}) {
    await flushPendingFieldCommit();
    const cur = targetCardId ? await kernel.cards.read(targetCardId) : activeCard.peek();
    if (!cur) return null;
    const res = await kernel.cards.mutate(cur.id, ops, { expectedRev: cur.rev, reason, actor: "host", skipSnapshot });
    if (activeId.peek() === cur.id) activeCard.set(res.card);
    metaList.set(await kernel.cards.listMeta());
    if (toastMsg) toastFn(toastMsg, "success");
    return res.card;
  }

  async function commitActive(reason, mutator, toastMsg = "") {
    await flushPendingFieldCommit();
    const cur = activeCard.peek();
    if (!cur) return null;
    const next = structuredClone(cur.data);
    if (mutator(next) === false) return null;
    const updated = await kernel.cards.commit(cur.id, cur.rev, next, { reason, actor: "host" });
    activeCard.set(updated);
    metaList.set(await kernel.cards.listMeta());
    if (toastMsg) toastFn(toastMsg, "success");
    return updated;
  }

  async function selectCardById(id) {
    await flushPendingFieldCommit();
    const tok = ++selectCardToken;
    wiPage.set(1);
    rxPage.set(1);
    activeGreetingIdx.set(0);
    activeId.set(id);
    const loadedCard = await kernel.cards.read(id);
    if (tok === selectCardToken) activeCard.set(loadedCard);
    return loadedCard;
  }

  async function refreshList(selectId = null) {
    let list = await kernel.cards.listMeta();
    if (!list.length) {
      const first = await kernel.cards.create({ name: "未命名角色" });
      list = await kernel.cards.listMeta();
      selectId = first.id;
    }
    metaList.set(list);
    const prevId = activeId.peek();
    const target = selectId || prevId || list[0].id;
    const exists = list.some((m) => m.id === target) ? target : list[0].id;
    if (exists !== prevId) activeGreetingIdx.set(0);
    const tok = ++selectCardToken;
    activeId.set(exists);
    const loadedCard = await kernel.cards.read(exists);
    if (tok === selectCardToken) activeCard.set(loadedCard);
    return loadedCard;
  }

  function registerActions(map = {}) {
    for (const [k, fn] of Object.entries(map)) {
      if (typeof fn === "function") actionHandlers.set(k, fn);
    }
  }

  async function dispatchAction(name, el, event) {
    const fn = actionHandlers.get(name);
    if (!fn) return false;
    await fn(el, event);
    return true;
  }

  const defaultMakeFrameworks = () => getBuiltinPresetFrameworks();

  return Object.freeze({
    kernel,
    aiConfigSignal,
    metaList, activeId, activeCard, activeTab, activeStab, mode, drawerOpen,
    filterText, pendingDiffs, diffTargets, theme, apiStatus,
    wiFilter, rxFilter, wiPage, rxPage, customWiPageSize, customRxPageSize,
    viewportTick, editingWiIndex, editingRxIndex, editingUiIndex, activeGreetingIdx, cardOrderSignal,
    naiMode, frameworks, activeFwId, extPrompts, profiles, activeProfileId,
    defaultMakeFrameworks,
    setToastHandler: (fn) => { if (typeof fn === "function") toastFn = fn; },
    toast: (msg, type) => toastFn(msg, type),
    hydratePersistedStore,
    queueFieldCommit,
    flushPendingFieldCommit,
    mutateActiveCard,
    commitActive,
    selectCardById,
    refreshList,
    registerActions,
    dispatchAction,
    hasAction: (name) => actionHandlers.has(name),
  });
}
