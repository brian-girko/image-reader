/* global CONTEXT_MENU_DEFAULTS, hasStoredContextMenuPrefs, setContextMenuPrefs, syncActionMenusFromPage */
'use strict';

const $ = selector => document.querySelector(selector);
const grant = $('#grant');
const cancel = $('#cancel');
const status = $('#status');

const sendResult = granted => {
  chrome.runtime.sendMessage({
    method: 'context-menu-permission-result',
    granted
  }, () => {
    void chrome.runtime.lastError;
    // close from the page too so a restarted worker does not leave this open
    window.close();
  });
};

grant.addEventListener('click', () => {
  grant.disabled = true;
  cancel.disabled = true;
  status.textContent = '';
  // must be called in this first synchronous turn to keep the user gesture
  chrome.permissions.request({
    permissions: ['contextMenus']
  }, async granted => {
    const e = chrome.runtime.lastError;
    if (e) {
      console.warn(e);
    }
    if (granted === true && !e) {
      try {
        if (!await hasStoredContextMenuPrefs()) {
          await setContextMenuPrefs(CONTEXT_MENU_DEFAULTS);
        }
        const ok = await syncActionMenusFromPage();
        if (!ok) {
          throw Error('Right-click menu could not be rebuilt');
        }
        status.textContent = 'Right-click menu enabled.';
        sendResult(true);
      }
      catch (ee) {
        console.warn(ee);
        grant.disabled = false;
        cancel.disabled = false;
        status.textContent = 'The permission was granted, but the menu could not be updated. Try again.';
      }
    }
    else {
      sendResult(false);
    }
  });
});

cancel.addEventListener('click', () => {
  grant.disabled = true;
  cancel.disabled = true;
  sendResult(false);
});
