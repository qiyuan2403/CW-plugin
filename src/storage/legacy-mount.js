import { normalizeRphubImport } from "../kernel/compat/rphub-profile.js";

export const LEGACY_DB_NAMES = Object.freeze({ VERSION_HISTORY: "CW_VH", AVATAR_HISTORY: "CW_AvatarHistory" });

export async function migrateLegacyPayload({ characters = [], snapshots = [], options = null }, kernel) {
  const report = { migratedCards: 0, migratedSnapshots: 0, quarantinedItems: 0, skipped: 0 }, idMap = new Map();
  for (const raw of characters) {
    if (!raw || typeof raw !== "object") { report.skipped++; continue; }
    const { card, report: rphubReport } = normalizeRphubImport(raw, "legacy-migration");
    const created = await kernel.cards.create(card, { reason: "legacy-migration" });
    if (raw.id) idMap.set(raw.id, created.id);
    if (typeof raw?.avatar === "string" && raw.avatar.startsWith("data:image")) {
      try {
        const b64 = raw.avatar.split(",")[1] || "";
        const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        await kernel.cards.setAvatar(created.id, created.rev, bytes, "image/png");
      } catch {}
    }
    report.migratedCards++;
    if (rphubReport.quarantined?.length) report.quarantinedItems += rphubReport.quarantined.length;
  }
  for (const snap of snapshots) {
    if (!snap || typeof snap !== "object") continue;
    const mappedId = idMap.get(snap.cardId || snap.charId || snap.characterId) || snap.cardId || snap.charId || snap.characterId;
    if (!mappedId) continue;
    await kernel.snapshots.importLegacy(mappedId, snap);
    report.migratedSnapshots++;
  }
  if (options && typeof options === "object") await kernel.kv.set("system", "legacyOptionsSnapshot", options);
  await kernel.kv.set("system", "legacyMigrationDone", { at: Date.now(), report });
  return report;
}
