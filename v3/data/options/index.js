/* global getRegions, REGIONS_KEY, CONTEXT_MENU_PREFS_KEY, CONTEXT_MENU_DEFAULTS, getContextMenuPrefs, setContextMenuPrefs, hasContextMenuPermission, allContextMenuPrefsDisabled, syncActionMenusFromPage */

'use strict';

const $ = selector => document.querySelector(selector);

$('#close-after').addEventListener('change', e => {
  const value = e.target.value;
  chrome.storage.local.set({
    'close-after': value === 'clipboard' ? 'clipboard' : Number(value)
  });
});

$('#auto-clipboard').addEventListener('change', e => {
  // same behavior as the OCR window: saving the pref is enough, but the
  // clipboard needs the optional permission granted from a user gesture
  chrome.storage.local.set({'auto-clipboard': e.target.checked});
  if (e.target.checked) {
    chrome.permissions.request({
      permissions: ['clipboardWrite']
    }, granted => {
      if (granted !== true) {
        alert(`Please enable the "Input data to the clipboard" permission for this extension in the browser's extensions manager.`);
      }
    });
  }
});

$('#magnify').addEventListener('change', e => {
  chrome.storage.local.set({magnify: e.target.checked});
});

// applied by the background on change; an empty popup string re-enables
// action.onClicked, which is what makes the legacy click behavior work
$('#legacy').addEventListener('change', e => {
  chrome.storage.local.set({'click-action': e.target.checked ? 'capture' : 'popup'});
});

const contextMenuEnable = $('#context-menu-enable');
const contextMenuOptions = $('#context-menu-options');
const contextMenuStatus = $('#context-menu-status');
const contextMenuBoxes = {
  oneTime: $('#context-menu-one-time'),
  newRegion: $('#context-menu-new-region'),
  savedRegions: $('#context-menu-saved-regions')
};
let contextMenuGranted = false;
let contextMenuPrefs = {...CONTEXT_MENU_DEFAULTS};
let contextMenuClickAction = 'popup';
let contextMenuBusy = false;

const renderContextMenuOptions = () => {
  contextMenuEnable.hidden = contextMenuGranted;
  contextMenuOptions.hidden = !contextMenuGranted;
  for (const key of Object.keys(contextMenuBoxes)) {
    contextMenuBoxes[key].checked = contextMenuGranted && contextMenuPrefs[key];
    contextMenuBoxes[key].disabled = !contextMenuGranted || contextMenuBusy;
  }
  if (!contextMenuGranted) {
    contextMenuStatus.textContent = 'Enable this to ask for the optional Context Menus permission. You can choose which entries appear after enabling.';
  }
  else if (contextMenuBusy) {
    contextMenuStatus.textContent = 'Updating the right-click menu...';
  }
  else if (allContextMenuPrefsDisabled(contextMenuPrefs) && contextMenuClickAction === 'capture') {
    contextMenuStatus.textContent = 'Only Show Popup Interface remains in the menu so you can switch back to the popup.';
  }
  else {
    contextMenuStatus.textContent = 'Choose which entries appear when you right-click the toolbar button.';
  }
};

const refreshContextMenu = async () => {
  const [granted, prefs, clickPrefs] = await Promise.all([
    hasContextMenuPermission(),
    getContextMenuPrefs(),
    chrome.storage.local.get({
      'click-action': 'popup'
    })
  ]);
  contextMenuGranted = granted;
  contextMenuPrefs = prefs;
  contextMenuClickAction = clickPrefs['click-action'] === 'capture' ? 'capture' : 'popup';
  renderContextMenuOptions();
};

contextMenuEnable.addEventListener('click', () => {
  contextMenuEnable.disabled = true;
  // must be called in this first synchronous turn to keep the user gesture
  chrome.permissions.request({
    permissions: ['contextMenus']
  }, granted => {
    const e = chrome.runtime.lastError;
    if (e) {
      console.warn(e);
    }
    if (granted === true && !e) {
      (async () => {
        await setContextMenuPrefs(CONTEXT_MENU_DEFAULTS);
        await syncActionMenusFromPage();
        await refreshContextMenu();
      })().catch(e => console.warn(e)).finally(() => {
        contextMenuEnable.disabled = false;
      });
    }
    else {
      contextMenuEnable.disabled = false;
      contextMenuStatus.textContent = 'Permission was not granted. Enable the menu when you are ready to allow it.';
    }
  });
});

const updateContextMenuPreference = async key => {
  if (contextMenuBusy || !contextMenuGranted) {
    return;
  }
  contextMenuBusy = true;
  contextMenuPrefs = {
    ...contextMenuPrefs,
    [key]: contextMenuBoxes[key].checked
  };
  renderContextMenuOptions();
  try {
    contextMenuPrefs = await setContextMenuPrefs(contextMenuPrefs);
    if (allContextMenuPrefsDisabled(contextMenuPrefs) && contextMenuClickAction === 'popup') {
      try {
        await chrome.permissions.remove({
          permissions: ['contextMenus']
        });
      }
      catch (e) {
        console.warn(e);
      }
    }
    await syncActionMenusFromPage();
    await refreshContextMenu();
  }
  catch (e) {
    console.warn(e);
    await refreshContextMenu();
  }
  finally {
    contextMenuBusy = false;
    renderContextMenuOptions();
  }
};

for (const [key, box] of Object.entries(contextMenuBoxes)) {
  box.addEventListener('change', () => updateContextMenuPreference(key));
}

const graniteButton = $('#granite-permission');
const graniteStatus = $('#granite-permission-status');

const granitePermission = request => new Promise(resolve => {
  chrome.runtime.sendMessage({
    method: 'granite-permission',
    request
  }, granted => {
    if (chrome.runtime.lastError) {
      console.warn(chrome.runtime.lastError.message);
      resolve(false);
      return;
    }
    resolve(granted === true);
  });
});

const refreshGranitePermission = async (denied = false) => {
  const granted = await granitePermission(false);
  graniteButton.disabled = granted;
  graniteButton.textContent = granted ? 'Access granted' : 'Grant access';
  if (granted) {
    graniteStatus.textContent = 'The extension can download the IBM Granite V2 High Accuracy model from its model host.';
  }
  else if (denied) {
    graniteStatus.textContent = 'Access was not granted. IBM Granite V2 High Accuracy cannot load its model until access is allowed.';
  }
  else {
    graniteStatus.textContent = 'IBM Granite V2 High Accuracy downloads its model from Cloudflare R2. Grant access before using this engine.';
  }
};

graniteButton.addEventListener('click', async () => {
  const granted = await granitePermission(true);
  await refreshGranitePermission(!granted);
});
const refreshPermissions = () => {
  refreshGranitePermission();
  refreshContextMenu();
};
window.addEventListener('focus', refreshPermissions);
chrome.permissions.onAdded?.addListener(refreshPermissions);
chrome.permissions.onRemoved?.addListener(refreshPermissions);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes[CONTEXT_MENU_PREFS_KEY] || changes['click-action'])) {
    refreshContextMenu();
  }
});
refreshGranitePermission();
refreshContextMenu();

$('#clear-regions').addEventListener('click', async () => {
  const regions = await getRegions();
  const sites = new Set(regions.map(r => r.origin).filter(Boolean));
  const ok = confirm(
    `Delete all ${regions.length} saved region${regions.length === 1 ? '' : 's'}` +
    (sites.size ? ` from ${sites.size} site${sites.size === 1 ? '' : 's'}` : '') +
    '? This cannot be undone.'
  );
  if (ok) {
    await chrome.storage.local.set({[REGIONS_KEY]: []});
  }
});

chrome.storage.local.get({
  'close-after': -1,
  'auto-clipboard': false,
  'magnify': false,
  'click-action': 'popup'
}).then(prefs => {
  $('#close-after').value = prefs['close-after'];
  $('#auto-clipboard').checked = prefs['auto-clipboard'];
  $('#magnify').checked = prefs['magnify'];
  $('#legacy').checked = prefs['click-action'] === 'capture';
});
