/* global getRegions, deleteRegion, saveRegion, originOf */

'use strict';

const $ = selector => document.querySelector(selector);

let currentOrigin = '';

const render = async () => {
  // this site's regions only, newest first
  const regions = (await getRegions())
    .filter(region => currentOrigin && region.origin === currentOrigin)
    .sort((a, b) => b.createdAt - a.createdAt);

  const list = $('#list');
  list.textContent = '';
  $('#empty').hidden = regions.length !== 0;

  for (const region of regions) {
    const li = document.createElement('li');
    li.dataset.id = region.id;

    const main = document.createElement('div');
    main.classList.add('item-main');

    const label = document.createElement('div');
    label.classList.add('label');
    label.textContent = region.label;
    label.title = 'Double-click to rename';
    label.addEventListener('dblclick', () => rename(region));

    const meta = document.createElement('div');
    meta.classList.add('meta');
    const size = `${Math.round(region.width)}×${Math.round(region.height)}`;
    meta.textContent = `${size} · saved ${when(region.createdAt)}`;

    main.append(label, meta);

    // like the action buttons below, await the send before closing so a
    // cold-starting worker cannot lose the message to window.close()
    const run = icon('run', 'Run OCR on this region');
    run.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({
        method: 'capture-region',
        id: region.id
      });
      window.close();
    });

    const redraw = icon('redraw', 'Redraw this region');
    redraw.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({
        method: 'redraw-region',
        id: region.id
      });
      window.close();
    });

    const renameBtn = icon('rename', 'Rename this region');
    renameBtn.addEventListener('click', () => rename(region));

    const del = icon('del', 'Delete this region');
    del.classList.add('del');
    del.addEventListener('click', async () => {
      await deleteRegion(region.id);
      render();
    });

    li.append(main, run, redraw, renameBtn, del);
    list.append(li);
  }
};

const ICONS = {
  run: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M4 2l9 6-9 6z"/></svg>',
  redraw: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M11.5 1.5l3 3L6 13l-3.8.8L3 10zM11 2l-.7.7-8 8-.5 2 2-.5 8-8L13 3z"/></svg>',
  rename: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M5 1h6v2H9v10h2v2H5v-2h2V3H5z"/></svg>',
  del: '<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" d="M6 2h4v1h4v1H2V3h4zm-3 3h10l-.7 9a1 1 0 0 1-1 .9H4.7a1 1 0 0 1-1-.9z"/></svg>'
};

const icon = (name, title) => {
  const b = document.createElement('button');
  b.classList.add('icon');
  b.innerHTML = ICONS[name];
  b.title = title;
  return b;
};

const when = ts => {
  const days = (Date.now() - ts) / 1000 / 60 / 60 / 24;
  if (days < 1) {
    return 'today';
  }
  if (days < 30) {
    return Math.round(days) + 'd ago';
  }
  return new Date(ts).toLocaleDateString();
};

// native prompt() is suppressed in Chrome action popups, so renaming
// uses an in-popup <dialog> instead
const renameDialog = $('#rename');
const renameInput = $('#rename-input');
const renameSave = $('#rename-save');
let renamingRegion = null;

const rename = region => {
  renamingRegion = region;
  renameInput.value = region.label;
  renameSave.disabled = !region.label.trim();
  if (!renameDialog.open) {
    renameDialog.showModal();
  }
  renameInput.select();
};

// Save is meaningless without a name, so keep it disabled while empty
renameInput.addEventListener('input', () => {
  renameSave.disabled = !renameInput.value.trim();
});

renameDialog.addEventListener('close', async () => {
  const value = renameDialog.returnValue;
  // Esc and other close requests set no value; reset to avoid stale leaks
  renameDialog.returnValue = '';
  const region = renamingRegion;
  renamingRegion = null;
  if (value !== 'save' || !region) {
    return;
  }
  const label = renameInput.value.trim();
  if (label) {
    await saveRegion({...region, label});
    render();
  }
});

// actions. The promise returned by sendMessage resolves only after an idle
// service worker has been woken and has dispatched the message; closing the
// popup before that races context teardown against the worker's cold start
// and can drop the message (the region picker then silently never appeared).
// Await first, close second.
const startQuickOcr = async () => {
  await chrome.runtime.sendMessage({method: 'quick-ocr'});
  window.close();
};

const dontShowPopup = $('#dont-show-popup');

dontShowPopup.addEventListener('change', async () => {
  const hidePopup = dontShowPopup.checked;
  dontShowPopup.disabled = true;
  try {
    await chrome.storage.local.set({
      'click-action': hidePopup ? 'capture' : 'popup'
    });
    if (hidePopup) {
      const result = await chrome.runtime.sendMessage({
        method: 'open-context-menu-permission'
      });
      if (result?.opened) {
        window.close();
        return;
      }
    }
  }
  catch (e) {
    console.warn(e);
  }
  dontShowPopup.disabled = false;
});

$('#draw').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({method: 'draw-region'});
  window.close();
});
$('#quick').addEventListener('click', async () => {
  await startQuickOcr();
});
$('#open-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

const getPopupOrigin = async tab => {
  if (!tab) {
    return '';
  }
  console.log(tab);

  let origin = originOf(tab.url || tab.pendingUrl || '');
  if (!origin && typeof tab.id === 'number') {
    try {
      // Some Chrome versions omit tab.url from popup queries even with
      // activeTab; reading the origin from the page uses the same grant.
      const [injection] = await chrome.scripting.executeScript({
        target: {
          tabId: tab.id
        },
        func: () => location.origin
      });
      console.log(injection);

      origin = originOf(injection?.result || '');
    }
    catch (e) {
      console.warn(e);
    }
  }
  if (!origin || origin === 'null' || origin.startsWith('chrome') || origin.startsWith('moz-')) {
    return '';
  }
  return origin;
};

const init = async () => {
  // activeTab is granted by opening the popup, so the URL is readable
  const [tabs, prefs] = await Promise.all([
    chrome.tabs.query({
      active: true,
      currentWindow: true
    }),
    chrome.storage.local.get({
      'click-action': 'popup'
    })
  ]);
  const tab = tabs[0];
  dontShowPopup.checked = prefs['click-action'] === 'capture';
  currentOrigin = await getPopupOrigin(tab);
  if (currentOrigin === '') {
    $('#draw').disabled = true;
  }

  render();
};

init();
