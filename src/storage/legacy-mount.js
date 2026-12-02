export const LEGACY_DB_NAMES = Object.freeze({ VERSION_HISTORY: "CW_VH", AVATAR_HISTORY: "CW_AvatarHistory" });

export async function migrateLegacyPayload({ characters = [], snapshots = [], options = null }, kernel) {
  const report = { migratedCards: 0, migratedSnapshots: 0, quarantinedItems: 0, skipped: 0 }, idMap = new Map();
  for (const raw of characters) {
    if (!raw || typeof raw !== "object") { report.skipped++; continue; }
    const created = await kernel.cards.create(raw, { reason: "legacy-migration" });
    if (raw.id) idMap.set(raw.id, created.id);
    if (typeof raw?.avatar === "string" && raw.avatar.startsWith("data:image")) {
      try {
        const mimeMatch = raw.avatar.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/i);
        const mime = mimeMatch ? mimeMatch[1].toLowerCase() : "image/png";
        const b64 = raw.avatar.split(",")[1] || "";
        const bin = typeof atob === "function" ? atob(b64) : Buffer.from(b64, "base64").toString("binary");
        await kernel.cards.setAvatar(created.id, created.rev, Uint8Array.from(bin, (c) => c.charCodeAt(0)), mime);
      } catch {}
    }
    report.migratedCards++;
    const qItems = await kernel.quarantine.list(created.id);
    if (qItems?.length) report.quarantinedItems += qItems.length;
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
