import { ConsumeMessage } from 'amqplib';
import { getRabbitConnection, assertDispatchTopology, QUEUES } from '../../messaging/rabbitmq';
import { dispatchOrder } from '../services/dispatchService';
import { query } from '../../db/pool';
import { logger } from '../../config/logger';

let isStopping = false;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;

export function stopDispatchConsumer(): void {
  isStopping = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(): void {
  if (isStopping || reconnectTimer) return;
  reconnectAttempt++;
  const delayMs = Math.min(10000, 1000 * Math.pow(1.5, reconnectAttempt - 1));
  logger.warn({ delayMs, attempt: reconnectAttempt }, 'Scheduling RabbitMQ dispatch consumer reconnect');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (isStopping) return;
    startDispatchConsumer().catch((err) => {
      logger.error({ err }, 'RabbitMQ dispatch consumer reconnect failed');
      scheduleReconnect();
    });
  }, delayMs);
}

export async function startDispatchConsumer(): Promise<void> {
  isStopping = false;
  const conn = await getRabbitConnection();
  const channel = await conn.createChannel();
  await assertDispatchTopology(channel);
  await channel.prefetch(10);
  reconnectAttempt = 0;

  channel.on('error', (err) => {
    logger.error({ err }, 'RabbitMQ dispatch consumer channel error');
  });
  channel.on('close', () => {
    if (!isStopping) {
      logger.warn('RabbitMQ dispatch consumer channel closed unexpectedly');
      scheduleReconnect();
    }
  });

  logger.info({ queue: QUEUES.dispatch }, 'Starting RabbitMQ dispatch consumer');

  await channel.consume(
    QUEUES.dispatch,
    async (msg: ConsumeMessage | null) => {
      if (!msg) return;

      const messageId = msg.properties.messageId;

      try {
        const body = JSON.parse(msg.content.toString('utf8')) as {
          order_id?: string;
          outbox_id?: string;
        };

        if (!body.order_id) {
          logger.warn({ messageId }, 'Dispatch message missing order_id; discarding to DLQ');
          channel.nack(msg, false, false);
          return;
        }

        // Fast idempotency check for exact duplicate broker deliveries (same messageId)
        if (messageId) {
          const already = await query(
            `SELECT 1 FROM processed_messages WHERE message_id = $1`,
            [messageId]
          );
          if (already.rowCount && already.rowCount > 0) {
            logger.debug({ messageId, orderId: body.order_id }, 'Skipping duplicate RabbitMQ message');
            channel.ack(msg);
            return;
          }
        }

        const result = await dispatchOrder(body.order_id);
        logger.debug({ result, messageId }, 'Processed dispatch message');

        if (messageId) {
          await query(
            `INSERT INTO processed_messages (message_id, queue_name)
             VALUES ($1, $2)
             ON CONFLICT (message_id) DO NOTHING`,
            [messageId, QUEUES.dispatch]
          );
        }

        channel.ack(msg);
      } catch (err) {
        logger.error({ err, messageId }, 'Error processing dispatch message; routing to DLQ');
        // Send to DLQ on unexpected poison error instead of hot-looping
        channel.nack(msg, false, false);
      }
    },
    { noAck: false }
  );
}
