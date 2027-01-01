export function readView(href) {
  const params = new URL(href).searchParams;
  return {
    status: params.get('status') || 'open',
    assignee: params.get('assignee') || '',
    labels: uniqueLabels(params.getAll('label')),
    q: params.get('q') || '',
    sort: params.get('sort') || 'updated',
    page: 1,
    cursor: null,
    selected: null,
  };
}

function uniqueLabels(labels) {
  return [...new Set(labels.filter(Boolean))];
}

// Only share filters. The recipient starts on the first page with no selection.
export function shareView(href, view) {
  const url = new URL(href);
  url.search = '';
  url.hash = '';
  const defaults = readView(url);
  for (const key of ['status', 'assignee', 'q', 'sort']) {
    if (view[key] && view[key] !== defaults[key]) url.searchParams.set(key, view[key]);
  }
  for (const label of uniqueLabels(view.labels ?? [])) {
    url.searchParams.append('label', label);
  }
  return url.href;
}
