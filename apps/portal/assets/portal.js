(() => {
  const wiredInputs = new WeakSet();
  const wireToggle = (button) => {
    const id = button.getAttribute("aria-controls");
    const input = id ? document.getElementById(id) : null;
    if (!(input instanceof HTMLInputElement)) return;
    wiredInputs.add(input);
    const showIcon = button.querySelector('[data-pw-icon="show"]');
    const hideIcon = button.querySelector('[data-pw-icon="hide"]');
    const showLabel = button.getAttribute("data-show-label") || "Show password";
    const hideLabel = button.getAttribute("data-hide-label") || "Hide password";
    button.addEventListener("click", () => {
      const visible = input.type === "password";
      input.type = visible ? "text" : "password";
      button.setAttribute("aria-pressed", visible ? "true" : "false");
      button.setAttribute("aria-label", visible ? hideLabel : showLabel);
      if (showIcon) showIcon.hidden = visible;
      if (hideIcon) hideIcon.hidden = !visible;
    });
    const form = input.closest("form");
    if (form && !form.dataset.pwResetWired) {
      form.dataset.pwResetWired = "1";
      form.addEventListener("submit", () => {
        for (const field of form.querySelectorAll("input")) {
          if (field instanceof HTMLInputElement && wiredInputs.has(field)) {
            field.type = "password";
          }
        }
      });
    }
  };

  for (const button of document.querySelectorAll("button[data-pw-toggle]")) wireToggle(button);
})();
