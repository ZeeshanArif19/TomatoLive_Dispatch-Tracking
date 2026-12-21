import { ConsumeMessage } from 'amqplib';
import { getRabbitConnection, assertDispatchTopology, QUEUES } from '../../messaging/rabbitmq';
import { dispatchOrder } from '../services/dispatchService';
import { logger } from '../../config/logger';

export async function startDispatchConsumer(): Promise<void> {
  const conn = await getRabbitConnection();
  const channel = await conn.createChannel();
  await assertDispatchTopology(channel);
  await channel.prefetch(10);

  logger.info({ queue: QUEUES.dispatch }, 'Starting RabbitMQ dispatch consumer');

  await channel.consume(
    QUEUES.dispatch,
    async (msg: ConsumeMessage | null) => {
      if (!msg) return;

      try {
        const body = JSON.parse(msg.content.toString('utf8')) as {
          order_id?: string;
          outbox_id?: string;
        };

        if (!body.order_id) {
          logger.warn({ messageId: msg.properties.messageId }, 'Dispatch message missing order_id; discarding');
          channel.nack(msg, false, false);
          return;
        }

        const result = await dispatchOrder(body.order_id);
        logger.debug({ result }, 'Processed dispatch message');
        channel.ack(msg);
      } catch (err) {
        logger.error({ err, messageId: msg.properties.messageId }, 'Error processing dispatch message');
        // Send to DLQ on unexpected poison error instead of hot-looping
        channel.nack(msg, false, false);
      }
    },
    { noAck: false }
  );
}
