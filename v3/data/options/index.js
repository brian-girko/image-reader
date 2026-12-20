/* global getRegions, REGIONS_KEY */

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
window.addEventListener('focus', () => refreshGranitePermission());
chrome.permissions.onAdded?.addListener(() => refreshGranitePermission());
chrome.permissions.onRemoved?.addListener(() => refreshGranitePermission());
refreshGranitePermission();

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
