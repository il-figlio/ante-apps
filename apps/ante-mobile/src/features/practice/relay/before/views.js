export function readView(href) {
  const params = new URL(href).searchParams;
  const label = params.get('label');
  return {
    status: params.get('status') || 'open',
    assignee: params.get('assignee') || '',
    labels: label ? [label] : [],
    q: params.get('q') || '',
    sort: params.get('sort') || 'updated',
    page: 1,
    cursor: null,
    selected: null,
  };
}

// Copy link on the inbox toolbar.
export function shareView(href) {
  return href;
}
