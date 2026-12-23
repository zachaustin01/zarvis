// Set the saved theme before first paint, so another theme never flashes the default. The list lives in theme.js.
try {
  const t = localStorage.getItem('zarvis.theme')
  if (['synthwave', 'blueprint', 'core'].includes(t)) document.documentElement.dataset.theme = t
} catch { /* storage blocked: the default theme */ }
