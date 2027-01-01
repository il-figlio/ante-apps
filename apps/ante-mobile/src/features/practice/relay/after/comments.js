export function createCommentOutbox({ postComment, nextRequestId }) {
  function enqueue({ issueId, body }) {
    return {
      issueId,
      body,
      clientRequestId: nextRequestId(),
      status: 'queued',
      comment: null,
    };
  }

  // Both Post and Retry send the same outbox item.
  async function send(item) {
    if (item.status !== 'queued' && item.status !== 'failed') {
      throw new Error(`Comment is already ${item.status}`);
    }

    item.status = 'sending';
    try {
      item.comment = await postComment({
        issueId: item.issueId,
        body: item.body,
        clientRequestId: item.clientRequestId,
      });
      item.status = 'sent';
      return item.comment;
    } catch (error) {
      item.status = 'failed';
      throw error;
    }
  }

  return { enqueue, send };
}
