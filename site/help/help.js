// Filter the rendered links. Search terms never leave this document.
const query = document.querySelector('#query');
if (query) {
  const links = [...document.querySelectorAll('#topics .task')];
  const clear = document.querySelector('#clear');
  const words = text => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const index = links.map(link => words(link.textContent + ' ' + link.dataset.search).join(' '));
  function filter() {
    const terms = words(query.value);
    let count = 0;
    links.forEach((link, i) => {
      link.hidden = !terms.every(term => index[i].includes(term));
      if (!link.hidden) count++;
    });
    for (const topic of document.querySelectorAll('.topic')) topic.hidden = !topic.querySelector('.task:not([hidden])');
    clear.hidden = !query.value;
    document.querySelector('#featured').hidden = terms.length > 0;
    document.querySelector('#empty').hidden = count > 0;
    document.querySelector('#results').textContent = terms.length
      ? count + (count === 1 ? ' result' : ' results') : 'Browse by topic';
  }
  function search(text) {
    query.value = text;
    filter();
    query.focus();
  }
  query.addEventListener('input', filter);
  clear.onclick = () => search('');
  document.querySelector('#reset').onclick = event => { event.preventDefault(); search(''); };
  for (const button of document.querySelectorAll('.quick button')) button.onclick = () => search(button.textContent);
  for (const control of document.querySelectorAll('.search, .quick')) control.hidden = false;
  window.addEventListener('pageshow', filter);
}

const dialog = document.querySelector('dialog');
if (dialog?.showModal) {
  const image = dialog.querySelector('img');
  dialog.querySelector('button').onclick = () => dialog.close();
  for (const link of document.querySelectorAll('.shot')) {
    link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      image.alt = link.querySelector('img').alt;
      image.src = link.href;
      dialog.querySelector('a').href = link.href;
      dialog.showModal();
    });
  }
}
