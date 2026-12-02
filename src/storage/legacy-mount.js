import { normalizeRphubImport } from "../kernel/compat/rphub-profile.js";

export const LEGACY_DB_NAMES = Object.freeze({
  VERSION_HISTORY: "CW_VH",
  AVATAR_HISTORY: "CW_AvatarHistory",
});

export async function migrateLegacyPayload({ characters = [], snapshots = [], options = null }, kernel) {
  const report = { migratedCards: 0, migratedSnapshots: 0, quarantinedItems: 0, skipped: 0 };
  const idMap = new Map();

  for (const raw of characters) {
    if (!raw || typeof raw !== "object") {
      report.skipped += 1;
      continue;
    }
    const { card, report: rphubReport } = normalizeRphubImport(raw, "legacy-migration");
    const created = await kernel.cards.create(card, { reason: "legacy-migration" });
    if (raw.id) idMap.set(raw.id, created.id);
    if (typeof raw?.avatar === "string" && raw.avatar.startsWith("data:image")) {
      try {
        const b64 = raw.avatar.split(",")[1] || "";
        const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await kernel.cards.setAvatar(created.id, created.rev, bytes, "image/png");
      } catch {}
    }
    report.migratedCards += 1;
    if (rphubReport.quarantined?.length) {
      report.quarantinedItems += rphubReport.quarantined.length;
    }
  }

  for (const snap of snapshots) {
    if (!snap || typeof snap !== "object") continue;
    const rawCid = snap.cardId || snap.charId || snap.characterId;
    const mappedId = idMap.get(rawCid) || rawCid;
    if (!mappedId) continue;
    await kernel.snapshots.importLegacy(mappedId, snap);
    report.migratedSnapshots += 1;
  }

  if (options && typeof options === "object") {
    await kernel.kv.set("system", "legacyOptionsSnapshot", options);
  }

  await kernel.kv.set("system", "legacyMigrationDone", { at: Date.now(), report });
  return report;
}
