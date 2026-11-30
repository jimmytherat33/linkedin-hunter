// JobHunter Assistant - background.
// Opens jobs in real browser tabs, clicks SDUI buttons via executeScript,
// and closes them when done, keeping the command-center tab untouched.
browser.runtime.onMessage.addListener(function (msg, sender, reply) {
  if (msg.type === 'jh_open_tab') {
    browser.tabs.create({ url: msg.url, active: !!msg.active }, function (tab) {
      reply({ ok: true, tabId: tab.id });
    });
    return true;
  }
  if (msg.type === 'jh_close_tab') {
    try { browser.tabs.remove(msg.tabId); } catch (e) {}
    reply({ ok: true });
    return true;
  }
  if (msg.type === 'jh_close_self') {
    try { browser.tabs.remove(sender.tab.id); } catch (e) {}
    reply({ ok: true });
    return true;
  }
  if (msg.type === 'jh_click') {
    // Click an element via executeScript in a fresh context (SDUI responds to this).
    var tabId = sender.tab.id;
    var idx = Number(msg.index) || 0;
    var sel = msg.selector || 'button';
    var code = '(function(){var a=Array.prototype.slice.call(document.querySelectorAll(' + JSON.stringify(sel) + '));var el=a[' + idx + '];if(!el)return false;el.scrollIntoView({block:"center"});el.click();return true;})()';
    browser.tabs.executeScript(tabId, { code: code, runAt: 'document_idle' }, function (res) {
      reply({ ok: true, result: res && res.length ? res[0] : null });
    });
    return true;
  }
});
