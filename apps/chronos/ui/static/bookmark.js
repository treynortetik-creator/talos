// Old bookmarks point at /. Only this origin knows where this browser last opened the page.
// The path carries no authority. The server still needs the HttpOnly cookie there.
try {
  var page = localStorage.getItem("chronos-page");
  if (/^\/chronos\/[a-f0-9]{32}\/$/.test(page) && location.pathname !== page) {
    location.replace(page + location.hash);
  }
} catch (_) {}
