// MicroBlocks Service Worker to support offline operation
// See https://serviceworke.rs/strategy-cache-and-update_service-worker_doc.html

var cacheName = 'MicroBlocks';

var filesToCache = [
  './microblocks.html',
  './favicon.ico',
  './files.txt',
  './manifest.json',

  './boardie/boardie.html',
  './boardie/vm.html',
  './boardie/styles.css',
  './boardie/boardie.js',
  './boardie/run_boardie.js',
  './boardie/run_boardie.wasm',
  './boardie/adafruit_font.ttf',

  './icons/Bunny192.png',
  './icons/Bunny512.png',

  './engine/flasher.js',
  './engine/mb-autosave.js',
  './engine/mb-block-search.js',
  './engine/mb-blocks.js',
  './engine/mb-boardie.js',
  './engine/mb-code-manager.js',
  './engine/mb-comm-port.js',
  './engine/mb-compiler.js',
  './engine/mb-connection.js',
  './engine/mb-decompiler.js',
  './engine/mb-editor.js',
  './engine/mb-esptool-stubs.js',
  './engine/mb-esptool.js',
  './engine/mb-file-picker.js',
  './engine/mb-files.js',
  './engine/mb-firmware.js',
  './engine/mb-function.js',
  './engine/mb-git.js',
  './engine/mb-help-strings.js',
  './engine/mb-help.js',
  './engine/mb-library-widgets.js',
  './engine/mb-parser.js',
  './engine/mb-project.js',
  './engine/mb-slots.js',
  './engine/mb-specs.js',
  './engine/mb-support.js',
  './engine/mb-tips.js',
  './engine/morphic.js',

  './ui/buttons.js',
  './ui/categories.js',
  './ui/devtools.js',
  './ui/elements.js',
  './ui/filebrowser.js',
  './ui/gettext.js',
  './ui/graph.js',
  './ui/ide.js',
  './ui/libraryinfo.js',
  './ui/menus.js',
  './ui/windows.js',

  './img/big-logo.svg',
  './img/bool_false.svg',
  './img/bool_true.svg',
  './img/button-down.svg',
  './img/button-left.svg',
  './img/button-ok.svg',
  './img/button-right.svg',
  './img/button-up.svg',
  './img/button-x.svg',
  './img/checkmark.svg',
  './img/colon-double-slash.svg',
  './img/double-arrow-v.svg',
  './img/dropdown-arrow.svg',
  './img/icon-arrow-90deg-up--16x16.svg',
  './img/icon-arrow-right--16x16.svg',
  './img/icon-checkmark--16x16.svg',
  './img/icon-close--16x16.svg',
  './img/icon-close.svg',
  './img/icon-dropdown--12x6.svg',
  './img/icon-file--24x24.svg',
  './img/icon-folder-open--16x16.svg',
  './img/icon-gear--24x24.svg',
  './img/icon-globe--24x24.svg',
  './img/icon-graph--16x16.svg',
  './img/icon-graph.svg',
  './img/icon-graph2.svg',
  './img/icon-plug--16x16.svg',
  './img/icon-plus--16x16.svg',
  './img/icon-redo--16x16.svg',
  './img/icon-start--24x24.svg',
  './img/icon-stop--24x24.svg',
  './img/icon-undo--16x16.svg',
  './img/icon-usb.svg',
  './img/icon-usb2.svg',
  './img/icon-usb3.svg',
  './img/icon-zoom-in--16x16.svg',
  './img/icon-zoom-out--16x16.svg',
  './img/icon-zoom-restore--16x16.svg',
  './img/keyboard-light.svg',
  './img/legacy-restoreZoom.svg',
  './img/legacy-zoomIn.svg',
  './img/legacy-zoomOut.svg',
  './img/logo-preloader.svg',
  './img/microblocks-ide-logo.svg',
  './img/mouse-left-button.svg',
  './img/mouse-right-button.svg',
  './img/note-eighth.svg',
  './img/note-half.svg',
  './img/note-quarter.svg',
  './img/note-sixteenth.svg',
  './img/note-whole.svg',
  './img/plus1.svg',
  './img/plus2.svg',
  './img/resize.svg',
  './img/rounded-corner.svg',
  './img/square.svg',
  './img/square11.svg',
  './img/trashcan-dark.svg',
  './img/trashcan-light.svg',
  './img/wave-noise.svg',
  './img/wave-sawtooth.svg',
  './img/wave-sine.svg',
  './img/wave-square.svg',
  './img/wave-triangle.svg',

  './lib/FileSaver.js',
  './lib/marked.umd.js',
  './lib/marked.umd.js.map',
  './lib/usbDfuDevice.js',
  './lib/webUSBBridges.js',
  './lib/webUSBSerial.js',

  './styles/components/_app-preloader.css',
  './styles/components/_buttons.css',
  './styles/components/_categories-libraries.css',
  './styles/components/_ide.css',
  './styles/components/_menus.css',
  './styles/components/_overlay.css',
  './styles/components/_scripts-pane-controls.css',
  './styles/components/_tips.css',
  './styles/components/_top-bar.css',
  './styles/components/_window.css',
  './styles/components/_wysiwyg.css',
  './styles/config/_config.css',
  './styles/generic/_body.css',
  './styles/generic/_button.css',
  './styles/generic/minireset.css',
  './styles/utilities/_drag.css',
];

self.addEventListener('install', function(e) {
  e.waitUntil(
    caches.open(cacheName).then(function(cache) {
      return cache.addAll(filesToCache);
    })
  );
  self.skipWaiting(); // make this become the active service worker
  console.log("service worker installed v01");
});

self.addEventListener('fetch', function(evt) {
  var isVersionCheck = (evt.request.url.indexOf("VERSION.txt") > -1);
  if (isVersionCheck) { // don't cache version checks
	evt.respondWith(fetch(evt.request));
  	return;
  }
  evt.respondWith(cachedFile(evt.request)); // use cached value
  evt.waitUntil(updateCachedFile(evt.request)); // update the cache if online
});

function cachedFile(request) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(request).then(function (matching) {
     if (matching) {
        return matching;
      } else {
        return fetch(request);
      }
    });
  });
}

function updateCachedFile(request) {
  return caches.open(cacheName).then(function (cache) {
    return fetch(request).then(function (response) {
      return cache.put(request, response);
    }).catch(function (error) { }); // ignore the error if fetch() fails
  });
}
