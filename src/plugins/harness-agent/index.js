export function activateHarnessPlugin(ctx) {
  const steeringQueue = [];

  function pruneToolOutput(text, maxChars = 2400) {
    const s = String(text || "");
    if (s.length <= maxChars) return s;
    const head = s.slice(0, Math.floor(maxChars * 0.65));
    const tail = s.slice(-Math.floor(maxChars * 0.25));
    return `${head}\n...[pruned ${s.length - head.length - tail.length} chars]...\n${tail}`;
  }

  const tools = Object.freeze({
    async read_card({ cardId, field }) {
      const card = await ctx.cards.read(cardId);
      if (!card) return { ok: false, error: "CARD_NOT_FOUND" };
      if (field) {
        return { ok: true, rev: card.rev, field, value: pruneToolOutput(card.data[field] || "") };
      }
      return { ok: true, rev: card.rev, meta: card.meta };
    },
    async search_worldbook({ cardId, keyword }) {
      const entries = await ctx.worldbook.query(cardId, keyword);
      return {
        ok: true,
        count: entries.length,
        entries: entries.slice(0, 12).map((e) => ({
          comment: e.comment || "",
          keys: e.keys || [],
          content: pruneToolOutput(e.content || "", 600),
        })),
      };
    },
    async patch_card({ cardId, expectedRev, ops }) {
      const res = await ctx.patch.apply(cardId, expectedRev, ops, { reason: "harness-agent" });
      return { ok: true, rev: res.card.rev, appliedCount: res.appliedCount };
    },
    async rollback_snapshot({ cardId, snapId }) {
      const card = await ctx.snapshots.rollback(cardId, snapId);
      return { ok: true, rev: card.rev };
    },
  });

  function steer(message) {
    steeringQueue.push({ message: String(message || ""), ts: Date.now() });
  }

  function drainSteering() {
    return steeringQueue.splice(0, steeringQueue.length);
  }

  async function runStep({ cardId, toolName, args }) {
    const fn = tools[toolName];
    if (!fn) throw new Error(`Unknown harness tool: ${toolName}`);
    const result = await fn({ cardId, ...args });
    const steered = drainSteering();
    return { result, steered };
  }

  ctx.on("card:committed", () => {});

  return Object.freeze({ tools, steer, drainSteering, runStep, pruneToolOutput });
}
