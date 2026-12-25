// Applies the saved theme before first paint (avoid flash). No data storage.
(function () {
  try {
    var t = localStorage.getItem('edu-theme');
    if (!t) t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
  } catch (e) { document.documentElement.dataset.theme = 'light'; }
})();
