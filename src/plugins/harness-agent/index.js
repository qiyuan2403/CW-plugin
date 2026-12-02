export function activateHarnessPlugin(ctx) {
  const steeringQueue = [];
  const pruneToolOutput = (text, maxChars = 2400) => {
    const s = String(text || "");
    if (s.length <= maxChars) return s;
    const h = Math.floor(maxChars * 0.65), t = Math.floor(maxChars * 0.25);
    return `${s.slice(0, h)}\n...[pruned ${s.length - h - t} chars]...\n${t > 0 ? s.slice(-t) : ""}`;
  };
  const tools = Object.freeze({
    async read_card({ cardId, field }) {
      const card = await ctx.cards.read(cardId);
      if (!card) return { ok: false, error: "CARD_NOT_FOUND" };
      return field ? { ok: true, rev: card.rev, field, value: pruneToolOutput(card.data[field] || "") } : { ok: true, rev: card.rev, meta: card.meta };
    },
    async search_worldbook({ cardId, keyword }) {
      const entries = await ctx.worldbook.query(cardId, keyword);
      return { ok: true, count: entries.length, entries: entries.slice(0, 12).map((e) => ({ comment: e.comment || "", keys: e.keys || [], content: pruneToolOutput(e.content || "", 600) })) };
    },
    async patch_card({ cardId, expectedRev, ops }) {
      const res = await ctx.patch.apply(cardId, expectedRev, ops, { reason: "harness-agent" });
      return { ok: true, rev: res.card.rev, appliedCount: res.appliedCount };
    },
    rollback_snapshot: async ({ cardId, snapId }) => ({ ok: true, rev: (await ctx.snapshots.rollback(cardId, snapId)).rev }),
  });
  const steer = (message) => steeringQueue.push({ message: String(message || ""), ts: Date.now() });
  const drainSteering = () => steeringQueue.splice(0, steeringQueue.length);
  async function runStep({ cardId, toolName, args }) {
    const fn = Object.prototype.hasOwnProperty.call(tools, toolName) ? tools[toolName] : null;
    if (!fn) throw new Error(`Unknown harness tool: ${toolName}`);
    return { result: await fn({ ...(args || {}), cardId }), steered: drainSteering() };
  }
  ctx.on("card:committed", () => {});
  return Object.freeze({ tools, steer, drainSteering, runStep, pruneToolOutput });
}
