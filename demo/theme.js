// Apply the saved theme before the first stylesheet and the deferred view bundle.
try {
  document.documentElement.dataset.darkmode = String(localStorage.getItem('demo.dark') === 'true');
} catch (_) { /* Storage may be disabled. Keep the default light theme. */ }
