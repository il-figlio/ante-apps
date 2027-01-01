export function createSearch(fetchIssues, onChange) {
  return async function search(text) {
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
    onChange({ ...state, ...result, loading: false });
  };
}
