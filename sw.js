/* Arrival: lets the phone install the website as an app. It keeps no copy of the pages, so people always get the latest version. */
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener("fetch", function () { /* network only */ });
