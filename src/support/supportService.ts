import OpenAI from 'openai';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { AuthUser } from '../common/types';
import { Errors } from '../common/errors/AppError';
import { query } from '../db/pool';
import { authorizeOrderRead } from '../orders/services/orderService';
import { OrderRow } from '../orders/repositories/orderMapper';
import {
  toolCalculateOrderEta,
  toolGetDelayEvents,
  toolGetOrderStatus,
  toolGetOrderTimeline,
  toolGetRiderLocation,
} from './supportTools';

export interface SupportAnswer {
  answer: string;
  mode: 'openai_tools' | 'deterministic_fallback';
  order_id: string;
  tools_called: string[];
  data: Record<string, unknown>;
}

const TOOL_DEFINITIONS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'Fetch the authoritative current status, payment status, and assigned rider for an order.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rider_location',
      description: 'Fetch the latest known rider coordinates and online status for an order.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate_order_eta',
      description: 'Calculate the current Haversine-adjusted ETA in minutes for an order.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_timeline',
      description: 'Fetch the chronological status transition history of an order.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_delay_events',
      description: 'Fetch recorded delay events and deterministic delay classification for an order.',
      parameters: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  },
];

async function executeTool(name: string, orderId: string): Promise<Record<string, unknown>> {
  switch (name) {
    case 'get_order_status':
      return (await toolGetOrderStatus(orderId)) as Record<string, unknown>;
    case 'get_rider_location':
      return (await toolGetRiderLocation(orderId)) as Record<string, unknown>;
    case 'calculate_order_eta':
      return (await toolCalculateOrderEta(orderId)) as Record<string, unknown>;
    case 'get_order_timeline':
      return (await toolGetOrderTimeline(orderId)) as Record<string, unknown>;
    case 'get_delay_events':
      return (await toolGetDelayEvents(orderId)) as Record<string, unknown>;
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

async function runDeterministicFallback(orderId: string, question: string): Promise<SupportAnswer> {
  const status = await toolGetOrderStatus(orderId);
  if (!status.found) {
    return {
      answer: `Order ${orderId} was not found.`,
      mode: 'deterministic_fallback',
      order_id: orderId,
      tools_called: ['get_order_status'],
      data: { status },
    };
  }

  const [etaRes, locRes, delayRes] = await Promise.all([
    toolCalculateOrderEta(orderId),
    toolGetRiderLocation(orderId),
    toolGetDelayEvents(orderId),
  ]);

  const lowerQ = question.toLowerCase();
  const parts: string[] = [
    `Order ${orderId} is currently ${status.status} (payment: ${status.payment_status}).`,
  ];

  if (lowerQ.includes('late') || lowerQ.includes('delay') || lowerQ.includes('why')) {
    if (delayRes.found && 'classification' in delayRes) {
      parts.push(
        `Delay classification: ${delayRes.classification} (confidence: ${delayRes.confidence}). ${delayRes.reason}`
      );
    }
  }

  if (etaRes.found && 'eta' in etaRes && etaRes.eta) {
    if (status.status === 'DELIVERED') {
      parts.push('This order has already been delivered.');
    } else if (status.status === 'CANCELLED') {
      parts.push('This order has been cancelled.');
    } else {
      parts.push(
        `Estimated arrival is approximately ${etaRes.eta.estimatedMinutes} minutes (${etaRes.eta.distanceKm} km adjusted Haversine distance).`
      );
    }
  }

  if (locRes.available) {
    parts.push(
      `Rider is currently ${locRes.is_online ? 'online' : 'offline'} near (${locRes.lat?.toFixed(4)}, ${locRes.lng?.toFixed(4)}).`
    );
  } else if (status.status !== 'DELIVERED' && status.status !== 'CANCELLED') {
    parts.push('Rider location is currently unavailable.');
  }

  return {
    answer: parts.join(' '),
    mode: 'deterministic_fallback',
    order_id: orderId,
    tools_called: ['get_order_status', 'get_rider_location', 'calculate_order_eta', 'get_delay_events'],
    data: { status, riderLocation: locRes, eta: etaRes, delay: delayRes },
  };
}

export async function askSupport(
  user: AuthUser,
  orderId: string,
  question: string
): Promise<SupportAnswer> {
  // Authorize access before invoking any tool or LLM
  const orderRes = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (orderRes.rowCount === 0) {
    throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
  }
  authorizeOrderRead(user, orderRes.rows[0]);

  if (!env.OPENAI_API_KEY) {
    return runDeterministicFallback(orderId, question);
  }

  try {
    const client = new OpenAI({ apiKey: env.OPENAI_API_KEY });
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content:
          'You are Tomato Live Order Support. You MUST call the provided tools to inspect the database before answering. ' +
          'Never invent order statuses, rider locations, ETAs, or delay causes. If data is unavailable, say so clearly. ' +
          `The authorized orderId is "${orderId}". Only query this orderId.`,
      },
      { role: 'user', content: question },
    ];

    const toolsCalled: string[] = [];
    const data: Record<string, unknown> = {};

    for (let step = 0; step < 4; step++) {
      const completion = await client.chat.completions.create({
        model: env.OPENAI_MODEL,
        messages,
        tools: TOOL_DEFINITIONS,
        tool_choice: step === 0 ? 'required' : 'auto',
      });

      const msg = completion.choices[0]?.message;
      if (!msg) break;

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        return {
          answer: msg.content ?? 'Unable to generate an answer from the retrieved order data.',
          mode: 'openai_tools',
          order_id: orderId,
          tools_called: toolsCalled,
          data,
        };
      }

      messages.push(msg);

      for (const call of msg.tool_calls) {
        const fnName = call.function.name;
        toolsCalled.push(fnName);
        // Always enforce the authorized orderId regardless of model arguments
        const toolResult = await executeTool(fnName, orderId);
        data[fnName] = toolResult;
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(toolResult),
        });
      }
    }

    return runDeterministicFallback(orderId, question);
  } catch (err) {
    logger.warn({ err, orderId }, 'OpenAI support call failed; falling back to deterministic mode');
    return runDeterministicFallback(orderId, question);
  }
}
