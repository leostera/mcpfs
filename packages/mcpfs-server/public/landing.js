(() => {
  const toastEl = document.getElementById("landing-toast");
  let toastTimer = null;

  function showToast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("is-visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove("is-visible");
    }, 2400);
  }

  document.addEventListener("click", (event) => {
    const copyBtn = event.target instanceof Element ? event.target.closest("[data-copy]") : null;
    if (copyBtn) {
      const text = copyBtn.getAttribute("data-copy") || "";
      const toastMsg = copyBtn.getAttribute("data-toast") || "Copied to clipboard";
      if (navigator.clipboard && text) {
        navigator.clipboard
          .writeText(text)
          .then(() => showToast(toastMsg))
          .catch(() => showToast("Copy failed — select and copy manually"));
      }
      return;
    }

    const tabBtn = event.target instanceof Element ? event.target.closest("[data-stage-tab]") : null;
    if (tabBtn) {
      const targetId = tabBtn.getAttribute("data-stage-tab");
      const stage = tabBtn.closest("[data-stage]");
      if (!stage || !targetId) return;
      stage.querySelectorAll("[data-stage-tab]").forEach((btn) => {
        btn.setAttribute("aria-selected", btn === tabBtn ? "true" : "false");
      });
      stage.querySelectorAll("[data-stage-panel]").forEach((panel) => {
        if (panel.getAttribute("data-stage-panel") === targetId) {
          panel.removeAttribute("hidden");
        } else {
          panel.setAttribute("hidden", "");
        }
      });
    }
  });
})();
