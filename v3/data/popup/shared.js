'use strict';

/* Shared between the popup pages (classic script) and the service
   worker (importScripts). Stores OCR regions as CSS pixels relative
   to the viewport, keyed per site origin — same idea as ocr-it's
   pinned region, one storage schema shared by background and UI. */

const REGIONS_KEY = 'regions';
const GRANITE_PACK_ORIGIN = 'https://pub-38421218e82c4d4ba2bc53974c28b55d.r2.dev/models/docling-v2-pack/*';

const CONTEXT_MENU_PREFS_KEY = 'context-menu-items';
const CONTEXT_MENU_DEFAULTS = {
  oneTime: true,
  newRegion: true,
  savedRegions: true
};
const ACTION_MENU_ONE_TIME = 'action-one-time-ocr';
const ACTION_MENU_NEW_REGION = 'action-select-new-region';
const ACTION_MENU_SAVED_REGIONS = 'action-saved-regions';
const ACTION_MENU_REGION_PREFIX = 'action-region:';
const ACTION_MENU_SHOW_POPUP = 'action-show-popup-interface';

const getRegions = async () => {
  const store = await chrome.storage.local.get({
    [REGIONS_KEY]: []
  });
  return store[REGIONS_KEY];
};

// eslint-disable-next-line no-unused-vars
const saveRegion = async region => {
  const regions = await getRegions();
  const index = regions.findIndex(r => r.id === region.id);
  if (index === -1) {
    regions.push(region);
  }
  else {
    regions[index] = region;
  }
  await chrome.storage.local.set({
    [REGIONS_KEY]: regions
  });
  return region;
};

// eslint-disable-next-line no-unused-vars
const deleteRegion = async id => {
  const regions = (await getRegions()).filter(r => r.id !== id);
  await chrome.storage.local.set({
    [REGIONS_KEY]: regions
  });
};

// eslint-disable-next-line no-unused-vars
const findRegion = async id => (await getRegions()).find(r => r.id === id);

// eslint-disable-next-line no-unused-vars
const originOf = href => {
  try {
    return new URL(href).origin;
  }
  catch (e) {
    return '';
  }
};

const normalizeContextMenuPrefs = prefs => ({
  oneTime: !prefs || prefs.oneTime !== false,
  newRegion: !prefs || prefs.newRegion !== false,
  savedRegions: !prefs || prefs.savedRegions !== false
});

const getContextMenuPrefs = async () => {
  const store = await chrome.storage.local.get({
    [CONTEXT_MENU_PREFS_KEY]: CONTEXT_MENU_DEFAULTS
  });
  return normalizeContextMenuPrefs(store[CONTEXT_MENU_PREFS_KEY]);
};

const hasStoredContextMenuPrefs = async () => {
  const store = await chrome.storage.local.get(CONTEXT_MENU_PREFS_KEY);
  return store[CONTEXT_MENU_PREFS_KEY] !== undefined;
};

const setContextMenuPrefs = async prefs => {
  const value = normalizeContextMenuPrefs(prefs);
  await chrome.storage.local.set({
    [CONTEXT_MENU_PREFS_KEY]: value
  });
  return value;
};

const allContextMenuPrefsDisabled = prefs => !prefs.oneTime && !prefs.newRegion && !prefs.savedRegions;

const hasContextMenuPermission = async () => {
  try {
    return await chrome.permissions.contains({
      permissions: ['contextMenus']
    });
  }
  catch (e) {
    console.warn(e);
    return false;
  }
};

const removeAllActionMenus = () => new Promise(resolve => {
  if (!chrome.contextMenus || typeof chrome.contextMenus.removeAll !== 'function') {
    return resolve();
  }
  chrome.contextMenus.removeAll(() => {
    const e = chrome.runtime.lastError;
    if (e) {
      console.warn(e);
    }
    resolve();
  });
});

const createActionMenuItem = item => new Promise(resolve => {
  if (!chrome.contextMenus || typeof chrome.contextMenus.create !== 'function') {
    return resolve(false);
  }
  chrome.contextMenus.create(item, () => {
    const e = chrome.runtime.lastError;
    if (e) {
      console.warn(e);
    }
    resolve(!e);
  });
});

const regionMenuTitle = region => {
  let label = String(region.label || 'Region').replace(/\s+/g, ' ').trim();
  if (label.length > 32) {
    label = label.slice(0, 31) + '…';
  }
  label = label.replace(/&/g, '&&');
  let host = region.origin || '';
  try {
    host = new URL(region.origin).hostname.replace(/^www\./, '');
  }
  catch (e) {}
  const width = Math.round(Number(region.width));
  const height = Math.round(Number(region.height));
  const size = Number.isFinite(width) && Number.isFinite(height) ? `${width}×${height}` : '';
  if (host) {
    return size ? `${label} — ${host} · ${size}` : `${label} — ${host}`;
  }
  return size ? `${label} · ${size}` : label;
};

const getActionMenuItems = async () => {
  const [prefs, regions, clickPrefs] = await Promise.all([
    getContextMenuPrefs(),
    getRegions(),
    chrome.storage.local.get({
      'click-action': 'popup'
    })
  ]);
  const items = [];
  if (prefs.oneTime) {
    items.push({
      id: ACTION_MENU_ONE_TIME,
      title: 'One-time OCR',
      contexts: ['action']
    });
  }
  if (prefs.newRegion) {
    items.push({
      id: ACTION_MENU_NEW_REGION,
      title: 'Select New Region',
      contexts: ['action']
    });
  }
  if (prefs.savedRegions && regions.length) {
    items.push({
      id: ACTION_MENU_SAVED_REGIONS,
      title: 'Saved Regions',
      contexts: ['action']
    });

    const sorted = regions.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const titles = new Map();
    const groups = new Map();
    for (const region of sorted) {
      const base = regionMenuTitle(region);
      if (!groups.has(base)) {
        groups.set(base, []);
      }
      groups.get(base).push({
        region,
        base
      });
    }
    for (const group of groups.values()) {
      if (group.length === 1) {
        titles.set(group[0].region.id, group[0].base);
        continue;
      }
      group.sort((a, b) =>
        (a.region.createdAt || 0) - (b.region.createdAt || 0) ||
        String(a.region.id).localeCompare(String(b.region.id))
      );
      group.forEach((entry, index) => {
        titles.set(entry.region.id, `${entry.base} (${index + 1})`);
      });
    }

    for (const region of sorted) {
      items.push({
        id: ACTION_MENU_REGION_PREFIX + region.id,
        parentId: ACTION_MENU_SAVED_REGIONS,
        title: titles.get(region.id),
        contexts: ['action']
      });
    }
  }
  items.push({
    id: ACTION_MENU_SHOW_POPUP,
    title: 'Show Popup Interface',
    type: 'checkbox',
    checked: clickPrefs['click-action'] === 'popup',
    contexts: ['action']
  });
  return items;
};

const rebuildActionMenus = async () => {
  if (!await hasContextMenuPermission()) {
    await removeAllActionMenus();
    return true;
  }
  if (!chrome.contextMenus) {
    return false;
  }
  const items = await getActionMenuItems();
  await removeAllActionMenus();
  let ok = true;
  for (const item of items) {
    if (!await createActionMenuItem(item)) {
      ok = false;
    }
  }
  return ok;
};

const syncActionMenusFromPage = async () => {
  try {
    const ok = await chrome.runtime.sendMessage({
      method: 'sync-action-menus'
    });
    if (ok === true) {
      return true;
    }
  }
  catch (e) {
    console.warn(e);
  }
  // Worker contexts can briefly lack an optional API binding after a grant.
  return rebuildActionMenus();
};
