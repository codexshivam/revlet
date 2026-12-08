export const THEME_STORAGE_KEY = "revlet-theme";
export const SYSTEM_DARK_QUERY = "(prefers-color-scheme: dark)";

// Runs before hydration so the workspace paints with the saved appearance.
export const themeBootstrapScript = `
  (() => {
    let preference;
    try { preference = localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}); } catch {}
    const dark = preference === "dark" ||
      (preference !== "light" && matchMedia(${JSON.stringify(SYSTEM_DARK_QUERY)}).matches);
    document.documentElement.classList.toggle("dark", dark);
  })();
`;
