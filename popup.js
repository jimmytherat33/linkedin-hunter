document.getElementById('open').addEventListener('click', function () {
  browser.tabs.query({ url: '*://www.linkedin.com/jobs/*' }, function (tabs) {
    if (tabs.length) {
      browser.tabs.update(tabs[0].id, { active: true });
    } else {
      browser.tabs.create({ url: 'https://www.linkedin.com/jobs/' });
    }
  });
});
document.getElementById('opts').addEventListener('click', function () {
  var h = document.getElementById('help');
  h.style.display = h.style.display === 'none' ? 'block' : 'none';
});
