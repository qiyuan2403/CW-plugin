// Stage 3 UX Polish: Soft-keyboard focusin scroll compensation, Escape/backdrop modal close, talkativeness/fav binding

export function mountUxPolish({ kernel, ui }) {
  // 1. Mobile soft-keyboard focusin scroll compensation (from Canary L17690-17706)
  document.addEventListener(
    "focusin",
    (e) => {
      const el = e.target;
      if (!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      setTimeout(() => {
        try {
          el.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } catch {}
      }, 80);
    },
    true
  );

  // 2. Escape key closes top-most open modal
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const opened = [...document.querySelectorAll(".modal-backdrop.open")];
    if (opened.length) {
      opened[opened.length - 1].classList.remove("open");
    }
  });

  // 3. Backdrop click closes modal
  document.addEventListener("click", (e) => {
    if (e.target && e.target.classList?.contains("modal-backdrop") && e.target.classList.contains("open")) {
      e.target.classList.remove("open");
    }
  });

  // 4. Sync talkativeness slider & fav toggle with active card
  function syncExtras(card) {
    if (!card) return;
    const talk = document.getElementById("c-talkativeness");
    const talkVal = document.getElementById("c-talk-val");
    const fav = document.getElementById("c-fav");
    const tv = card.data.talkativeness ?? "0.5";
    if (talk && document.activeElement !== talk) talk.value = String(tv);
    if (talkVal) talkVal.textContent = String(tv);
    if (fav) fav.checked = !!card.data.fav;
  }

  const talkEl = document.getElementById("c-talkativeness");
  if (talkEl) {
    talkEl.addEventListener("input", () => {
      const lbl = document.getElementById("c-talk-val");
      if (lbl) lbl.textContent = talkEl.value;
    });
    talkEl.addEventListener("change", async () => {
      const card = ui.getActiveCard();
      if (!card) return;
      const next = structuredClone(card.data);
      next.talkativeness = String(talkEl.value);
      const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "field-talkativeness" });
      ui.setActiveCard(updated);
    });
  }

  const favEl = document.getElementById("c-fav");
  if (favEl) {
    favEl.addEventListener("change", async () => {
      const card = ui.getActiveCard();
      if (!card) return;
      const next = structuredClone(card.data);
      next.fav = !!favEl.checked;
      const updated = await kernel.cards.commit(card.id, card.rev, next, { reason: "field-fav" });
      ui.setActiveCard(updated);
    });
  }

  kernel.events.on("card:committed", () => syncExtras(ui.getActiveCard()));
  setTimeout(() => syncExtras(ui.getActiveCard()), 150);
}
