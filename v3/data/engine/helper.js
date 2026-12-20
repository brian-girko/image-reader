if (typeof self.execute === 'undefined') {
  const methods = {};

  const observe = e => {
    if (e.data) {
      const {command, id, report, result, message} = e.data;

      if (methods[id]) {
        if (command === 'report') {
          methods[id].report(report);
        }
        else if (command === 'result') {
          result.timings = {
            ...(result.timings || {}),
            totalMs: performance.now() - methods[id].start
          };
          methods[id].resolve(result);
        }
        else if (command === 'error') {
          methods[id].reject(Error(message));
        }

        if (command === 'result' || command === 'error') {
          methods[id].frame.remove();
          delete methods[id];
        }
      }
    }
  };
  addEventListener('message', observe);

  self.execute = ({
    signal,
    lang,
    src,
    accuracy = '4.0.0'
  }, report) => new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    const id = 'worker-' + Math.random();
    methods[id] = {report, resolve, reject, frame, start: performance.now()};
    frame.src = chrome.runtime.getURL('/data/engine/index.html?id=' + id);
    frame.style.display = 'none';
    frame.onload = () => frame.contentWindow.postMessage({
      lang,
      src,
      accuracy
    }, '*');
    document.documentElement.append(frame);
    // closing the panel (or an accuracy switch) aborts the engine; the
    // await must settle, or run()'s finally never releases the queue
    signal.addEventListener('abort', () => {
      frame.remove();
      delete methods[id];
      reject(Error('Aborted'));
    });
  });
}

// a missing box (a re-run on a panel whose job setup failed) must not
// crash the destructure; falsy width/height already degrade to the
// full image below
self.crop = (href, {width, height, left, top} = {}, mode = 'normal') => new Promise((resolve, reject) => {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const img = new Image();
  img.onload = () => {
    canvas.width = width || img.width;
    canvas.height = height || img.height;
    if (width && height) {
      ctx.drawImage(img, left, top, width, height, 0, 0, width, height);
    }
    else {
      ctx.drawImage(img, 0, 0);
    }
    if (mode === 'invert' || mode === 'gray') {
      ctx.globalCompositeOperation = mode === 'gray' ? 'saturation' : 'difference';
      ctx.fillStyle = '#fff';
      ctx.globalAlpha = 1;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    resolve(canvas.toDataURL());
  };
  // a missing or malformed href must reject; an unsettled promise would
  // leave the panel on "Please wait..." forever
  img.onerror = () => reject(Error('cannot decode the image'));
  img.src = href;
});

// eslint-disable-next-line semi
''
