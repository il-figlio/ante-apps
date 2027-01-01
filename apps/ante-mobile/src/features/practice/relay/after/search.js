export function createSearch(fetchIssues, onChange) {
  let latest = 0;
  return async function search(text) {
    const request = ++latest;
    const query = text.trim();
    const state = { query, items: [], loading: Boolean(query), error: null };
    onChange(state);
    if (!query) return;

    let result;
    try {
      result = { items: await fetchIssues(query) };
    } catch (error) {
      result = { error: error.message };
    }
    // Clearing the field or repeating a query also supersedes earlier work.
    if (request !== latest) return;
    onChange({ ...state, ...result, loading: false });
  };
}
