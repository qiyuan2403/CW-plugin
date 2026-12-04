export function mountUxPolish({ kernel, ui }) {
  document.addEventListener("focusin", (e) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || "")) setTimeout(() => { try { e.target.scrollIntoView({ block: "nearest", behavior: "smooth" }); } catch {} }, 80);
  }, true);

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const opened = [...document.querySelectorAll(".modal-backdrop.open")];
    const top = opened[opened.length - 1];
    if (top) { top.classList.remove("open"); document.dispatchEvent(new CustomEvent("cw:modal-closed", { detail: { id: top.id } })); }
  });

  document.addEventListener("click", (e) => {
    if (e.target?.classList?.contains("modal-backdrop") && e.target.classList.contains("open")) {
      e.target.classList.remove("open");
      document.dispatchEvent(new CustomEvent("cw:modal-closed", { detail: { id: e.target.id } }));
    }
  });

  const syncExtras = (card) => {
    if (!card) return;
    const talk = document.getElementById("c-talkativeness"), tv = String(card.data.talkativeness ?? "0.5");
    if (talk && document.activeElement !== talk) talk.value = tv;
    if (document.getElementById("c-talk-val")) document.getElementById("c-talk-val").textContent = tv;
    if (document.getElementById("c-fav")) document.getElementById("c-fav").checked = !!card.data.fav;
  };

  const commitField = async (key, val, reason) => {
    const card = ui.getActiveCard();
    if (!card) return;
    const next = structuredClone(card.data);
    next[key] = val;
    ui.setActiveCard(await kernel.cards.commit(card.id, card.rev, next, { reason }));
  };

  const talkEl = document.getElementById("c-talkativeness");
  if (talkEl) {
    talkEl.addEventListener("input", () => { if (document.getElementById("c-talk-val")) document.getElementById("c-talk-val").textContent = talkEl.value; });
    talkEl.addEventListener("change", () => commitField("talkativeness", String(talkEl.value), "field-talkativeness"));
  }
  const favEl = document.getElementById("c-fav");
  favEl?.addEventListener("change", () => commitField("fav", !!favEl.checked, "field-fav"));

  kernel.events.on("card:committed", () => syncExtras(ui.getActiveCard()));
  kernel.events.on("card:selected", () => setTimeout(() => syncExtras(ui.getActiveCard()), 20));
  setTimeout(() => syncExtras(ui.getActiveCard()), 150);
}
