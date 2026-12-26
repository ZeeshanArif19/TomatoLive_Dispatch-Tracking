import amqplib, { Channel, ChannelModel, ConfirmChannel } from 'amqplib';
import { env } from '../config/env';
import { logger } from '../config/logger';

export const QUEUES = {
  dispatch: 'dispatch.orders',
  dispatchDlx: 'dispatch.dlx',
  dispatchDlq: 'dispatch.orders.dlq',
};

let connection: ChannelModel | null = null;
let publisherChannel: ConfirmChannel | null = null;

export async function getRabbitConnection(): Promise<ChannelModel> {
  if (!connection) {
    connection = await amqplib.connect(env.RABBITMQ_URL);
    connection.on('error', (err) => {
      logger.error({ err }, 'RabbitMQ connection error');
    });
    connection.on('close', () => {
      logger.warn('RabbitMQ connection closed');
      connection = null;
      publisherChannel = null;
    });
  }
  return connection;
}

export async function assertDispatchTopology(channel: Channel): Promise<void> {
  await channel.assertExchange(QUEUES.dispatchDlx, 'direct', { durable: true });
  await channel.assertQueue(QUEUES.dispatchDlq, { durable: true });
  await channel.bindQueue(QUEUES.dispatchDlq, QUEUES.dispatchDlx, QUEUES.dispatch);

  await channel.assertQueue(QUEUES.dispatch, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': QUEUES.dispatchDlx,
      'x-dead-letter-routing-key': QUEUES.dispatch,
    },
  });
}

export async function getPublisherChannel(): Promise<ConfirmChannel> {
  if (!publisherChannel) {
    const conn = await getRabbitConnection();
    const ch = await conn.createConfirmChannel();
    await assertDispatchTopology(ch);
    ch.on('close', () => {
      publisherChannel = null;
    });
    ch.on('error', (err) => {
      logger.error({ err }, 'RabbitMQ publisher channel error');
    });
    publisherChannel = ch;
  }
  return publisherChannel;
}

/**
 * Publishes a persistent message and waits for RabbitMQ broker publisher confirm.
 * Rejects if the broker nacks or disconnects before confirming.
 */
export async function publishToDispatchQueue(
  messageId: string,
  payload: Record<string, unknown>
): Promise<void> {
  const ch = await getPublisherChannel();
  const content = Buffer.from(JSON.stringify(payload), 'utf8');

  await new Promise<void>((resolve, reject) => {
    ch.sendToQueue(
      QUEUES.dispatch,
      content,
      {
        persistent: true,
        messageId,
        contentType: 'application/json',
        timestamp: Math.floor(Date.now() / 1000),
      },
      (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      }
    );
  });
}

export async function closeRabbit(): Promise<void> {
  if (publisherChannel) {
    await publisherChannel.close().catch(() => {});
    publisherChannel = null;
  }
  if (connection) {
    await connection.close().catch(() => {});
    connection = null;
  }
}
