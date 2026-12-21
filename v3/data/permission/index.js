/* global GRANITE_PACK_ORIGIN */
'use strict';

const $ = selector => document.querySelector(selector);
const grant = $('#grant');
const cancel = $('#cancel');
const status = $('#status');

const sendResult = granted => {
  chrome.runtime.sendMessage({
    method: 'granite-permission-result',
    granted
  }, () => {
    // the worker closes this window after resolving the pending request
    void chrome.runtime.lastError;
  });
};

grant.addEventListener('click', () => {
  // must be called in this first synchronous turn to keep the user gesture
  chrome.permissions.request({
    origins: [GRANITE_PACK_ORIGIN]
  }, granted => {
    const e = chrome.runtime.lastError;
    if (e) {
      console.warn(e);
    }
    if (granted === true && !e) {
      status.textContent = 'Access granted. Loading the model...';
      grant.disabled = true;
      cancel.disabled = true;
      sendResult(true);
    }
    else {
      status.textContent = 'Access was not granted. Try again or close this window.';
    }
  });
});

cancel.addEventListener('click', () => {
  sendResult(false);
});
