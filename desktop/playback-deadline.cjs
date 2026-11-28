async function withDeadline(promise, milliseconds, fallback) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(fallback), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function readFrame(frame, code, userGesture = false) {
  return withDeadline(Promise.resolve().then(() => frame.executeJavaScript(code, userGesture)).catch(() => null), 3500, null);
}

module.exports = {withDeadline, readFrame};
