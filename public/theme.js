// Apply the saved light/dark choice before the page paints (no flash).
(function () { try { var t = localStorage.getItem('tracker-theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) {} })();
