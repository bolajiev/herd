(() => {
  const video = document.getElementById("demo-video");
  const chapters = [...document.querySelectorAll(".chapter[data-time]")];

  function markChapter(time) {
    for (const button of chapters) {
      const start = Number(button.dataset.time);
      button.classList.toggle("is-active", time >= start);
    }
    // Only the latest chapter at or before the playhead stays active.
    let active = null;
    for (const button of chapters) {
      if (time >= Number(button.dataset.time)) active = button;
    }
    for (const button of chapters) {
      button.classList.toggle("is-active", button === active);
      if (button === active) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  if (video) {
    for (const button of chapters) {
      button.addEventListener("click", () => {
        const time = Number(button.dataset.time) || 0;
        video.currentTime = time;
        video.play().catch(() => {});
        video.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
    video.addEventListener("timeupdate", () => markChapter(video.currentTime));
    video.addEventListener("loadedmetadata", () => markChapter(video.currentTime || 0));
  }

  for (const button of document.querySelectorAll(".copy-btn[data-copy]")) {
    button.addEventListener("click", async () => {
      const text = button.dataset.copy || "";
      try {
        await navigator.clipboard.writeText(text);
        const previous = button.textContent;
        button.textContent = "Copied";
        setTimeout(() => { button.textContent = previous; }, 1400);
      } catch {
        button.textContent = "Select & copy";
      }
    });
  }
})();
