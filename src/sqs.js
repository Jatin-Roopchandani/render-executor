"use strict";

// SQS adapter — the orchestrator's view of the queues. Knows nothing about
// rendering. Wraps: receive (long-poll), delete (mark a job done), extend the
// visibility lease (heartbeat), and send a completion to the results queue.

const {
  SQSClient,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  SendMessageCommand,
} = require("@aws-sdk/client-sqs");

const cfg = require("./config");

const client = new SQSClient({ region: cfg.region });

// Long-poll for one job. Returns the raw SQS message, or null if the queue was
// empty for the wait window.
async function receiveOne() {
  const res = await client.send(
    new ReceiveMessageCommand({
      QueueUrl: cfg.renderQueueUrl,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: cfg.pollWaitSeconds,
      VisibilityTimeout: cfg.visibilitySeconds,
    })
  );
  return res.Messages && res.Messages.length ? res.Messages[0] : null;
}

// Mark a job DONE — remove it from the render queue. Only ever called on success
// (golden rule: delete only on success; a failure just doesn't delete, so SQS
// redelivers and eventually dead-letters).
async function markDone(receiptHandle) {
  await client.send(
    new DeleteMessageCommand({
      QueueUrl: cfg.renderQueueUrl,
      ReceiptHandle: receiptHandle,
    })
  );
}

// Extend the lease while a healthy render is still running, so SQS doesn't
// redeliver a slow-but-fine job.
async function extendLease(receiptHandle, seconds = cfg.visibilitySeconds) {
  await client.send(
    new ChangeMessageVisibilityCommand({
      QueueUrl: cfg.renderQueueUrl,
      ReceiptHandle: receiptHandle,
      VisibilityTimeout: seconds,
    })
  );
}

// Release a message back to the queue immediately (e.g. on a caught failure or
// a Spot-interruption hand-off) so it retries without waiting out the lease.
async function release(receiptHandle) {
  await extendLease(receiptHandle, 0);
}

// Post a completion to the results queue (the backend's signal that a render
// finished). Best-effort: the rendered file is already in S3, so a failure here
// is logged, not fatal.
async function sendResult(result) {
  await client.send(
    new SendMessageCommand({
      QueueUrl: cfg.resultsQueueUrl,
      MessageBody: JSON.stringify(result),
    })
  );
}

module.exports = { receiveOne, markDone, extendLease, release, sendResult };
