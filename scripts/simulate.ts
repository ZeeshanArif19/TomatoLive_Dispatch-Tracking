/**
 * Tomato Live — Concurrent Load & Correctness Simulator
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 ORDERS=200 RIDERS=100 RESTAURANTS=10 CUSTOMERS=50 npx tsx scripts/simulate.ts
 *
 * Generates genuine concurrent orders, payment webhooks, READY transitions,
 * rider location pings, offer acceptances, rejections, and expirations.
 */
import crypto from 'crypto';
import { signWebhookPayload } from '../src/utils/crypto';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number(process.env.RIDERS ?? 100);
const NUM_RESTAURANTS = Number(process.env.RESTAURANTS ?? 10);
const NUM_CUSTOMERS = Number(process.env.CUSTOMERS ?? 50);
const NUM_ORDERS = Number(process.env.ORDERS ?? 200);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY ?? 2);
const BASE_LAT = 31.224;
const BASE_LNG = 75.701;

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

async function apiJson<T>(
  path: string,
  options: Omit<RequestInit, 'headers'> & { token?: string; rawBody?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers ?? {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers,
    body: options.rawBody ?? options.body,
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, body };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function main() {
  console.log(
    `Starting Tomato Live simulator: ${NUM_RIDERS} riders, ${NUM_RESTAURANTS} restaurants, ${NUM_CUSTOMERS} customers, ${NUM_ORDERS} orders against ${BASE_URL}`
  );

  // 1. Seed evaluation actors
  const actorsRes = await apiJson<{
    riders: Actor[];
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: BASE_LAT, lng: BASE_LNG },
      rider_capacity: RIDER_CAPACITY,
    }),
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create eval actors: HTTP ${actorsRes.status} ${JSON.stringify(actorsRes.body)}`);
  }

  const { riders, restaurants, customers } = actorsRes.body;

  // Fetch default menu item per restaurant
  const menuByRestaurant = new Map<string, { id: string; price: number }>();
  for (const r of restaurants) {
    const menuRes = await apiJson<{ items: Array<{ id: string; price: number }> }>(
      `/api/restaurants/${r.id}/menu`
    );
    menuByRestaurant.set(r.id, menuRes.body.items[0]);
  }

  let ordersCreated = 0;
  let ordersReady = 0;
  let offersAccepted = 0;
  let offersRejected = 0;
  let failedOps = 0;
  const dispatchLatenciesMs: number[] = [];
  const orderAssignments = new Map<string, Set<string>>();
  const riderLoad = new Map<string, number>();
  const readyTimestamps = new Map<string, number>();

  // 2. Periodically move riders (simulated 5s ping loop)
  const stopPings = { value: false };
  const pingLoop = (async () => {
    while (!stopPings.value) {
      await Promise.all(
        riders.slice(0, Math.min(riders.length, 40)).map(async (r) => {
          const lat = BASE_LAT + (Math.random() - 0.5) * 0.015;
          const lng = BASE_LNG + (Math.random() - 0.5) * 0.015;
          await apiJson(`/api/riders/${r.id}/location`, {
            method: 'POST',
            token: r.token,
            body: JSON.stringify({ lat, lng }),
          }).catch(() => {});
        })
      );
      await new Promise((res) => setTimeout(res, 2000));
    }
  })();

  // 3. Concurrently create orders, pay via signed webhook, accept, and mark READY
  const createBatchSize = 25;
  for (let start = 0; start < NUM_ORDERS; start += createBatchSize) {
    const sliceEnd = Math.min(NUM_ORDERS, start + createBatchSize);
    const jobs: Promise<void>[] = [];
    for (let i = start; i < sliceEnd; i++) {
      jobs.push(
        (async () => {
          const customer = customers[i % customers.length];
          const restaurant = restaurants[i % restaurants.length];
          const item = menuByRestaurant.get(restaurant.id)!;

          const createRes = await apiJson<{ id: string; total: number }>('/api/orders', {
            method: 'POST',
            token: customer.token,
            headers: { 'Idempotency-Key': `sim-${crypto.randomUUID()}` },
            body: JSON.stringify({
              restaurant_id: restaurant.id,
              items: [{ menu_item_id: item.id, quantity: 1 }],
              delivery_lat: BASE_LAT + (Math.random() - 0.5) * 0.01,
              delivery_lng: BASE_LNG + (Math.random() - 0.5) * 0.01,
            }),
          });
          if (createRes.status !== 201) {
            failedOps++;
            return;
          }
          ordersCreated++;
          const order = createRes.body;

          // Pay via signed webhook
          const rawBody = JSON.stringify({
            id: `evt_sim_${crypto.randomUUID()}`,
            type: 'payment.succeeded',
            data: { order_id: order.id, amount: order.total },
          });
          const sig = signWebhookPayload(WEBHOOK_SECRET, Math.floor(Date.now() / 1000), rawBody);
          const whRes = await apiJson('/api/payments/webhook', {
            method: 'POST',
            rawBody,
            headers: { 'X-Signature': sig },
          });
          if (whRes.status !== 200) {
            failedOps++;
            return;
          }

          // Restaurant accepts & marks READY
          const accRes = await apiJson(`/api/orders/${order.id}/status`, {
            method: 'POST',
            token: restaurant.token,
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          if (accRes.status !== 200) {
            failedOps++;
            return;
          }

          const readyStart = Date.now();
          const readyRes = await apiJson(`/api/orders/${order.id}/status`, {
            method: 'POST',
            token: restaurant.token,
            body: JSON.stringify({ status: 'READY' }),
          });
          if (readyRes.status !== 200) {
            failedOps++;
            return;
          }
          ordersReady++;
          readyTimestamps.set(order.id, readyStart);
        })()
      );
    }
    await Promise.all(jobs);
  }

  // 4. Poll rider offers concurrently and accept/reject realistically
  const pollDeadline = Date.now() + 25000;
  while (Date.now() < pollDeadline && offersAccepted < ordersReady) {
    await Promise.all(
      riders.map(async (r) => {
        const res = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { token: r.token }
        );
        if (res.status !== 200 || !res.body.offers) return;

        for (const offer of res.body.offers) {
          const shouldReject = Math.random() < 0.05;
          if (shouldReject) {
            const rej = await apiJson(`/api/riders/${r.id}/offers/${offer.offer_id}/reject`, {
              method: 'POST',
              token: r.token,
            });
            if (rej.status === 200) offersRejected++;
          } else {
            const acc = await apiJson(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
              method: 'POST',
              token: r.token,
            });
            if (acc.status === 200) {
              offersAccepted++;
              const readyAt = readyTimestamps.get(offer.order_id);
              if (readyAt) dispatchLatenciesMs.push(Date.now() - readyAt);

              const set = orderAssignments.get(offer.order_id) ?? new Set<string>();
              set.add(r.id);
              orderAssignments.set(offer.order_id, set);

              riderLoad.set(r.id, (riderLoad.get(r.id) ?? 0) + 1);
            }
          }
        }
      })
    );
    await new Promise((res) => setTimeout(res, 500));
  }

  stopPings.value = true;
  await pingLoop;

  // 5. Compute correctness & performance metrics
  let doubleAssignments = 0;
  for (const [, set] of orderAssignments) {
    if (set.size > 1) doubleAssignments++;
  }

  let capacityViolations = 0;
  for (const r of riders) {
    const load = riderLoad.get(r.id) ?? 0;
    if (load > (r.capacity ?? RIDER_CAPACITY)) {
      capacityViolations++;
    }
  }

  const avgLatency =
    dispatchLatenciesMs.length > 0
      ? Math.round(dispatchLatenciesMs.reduce((a, b) => a + b, 0) / dispatchLatenciesMs.length)
      : 0;
  const p95Latency = Math.round(percentile(dispatchLatenciesMs, 95));
  const utilizedRiders = [...riderLoad.values()].filter((v) => v > 0).length;
  const totalOffersActioned = offersAccepted + offersRejected;

  console.log('\n=== Tomato Live Simulation Report ===');
  console.log(`Orders created:        ${ordersCreated}`);
  console.log(`Orders dispatched:     ${ordersReady}`);
  console.log(`Orders assigned:       ${offersAccepted}`);
  console.log(`Orders pending:        ${Math.max(0, ordersReady - offersAccepted)}`);
  console.log(
    `Offer acceptance rate: ${totalOffersActioned > 0 ? ((offersAccepted / totalOffersActioned) * 100).toFixed(1) : '0.0'}%`
  );
  console.log(`Avg dispatch latency:  ${avgLatency} ms`);
  console.log(`P95 dispatch latency:  ${p95Latency} ms`);
  console.log(`Rider utilization:     ${((utilizedRiders / riders.length) * 100).toFixed(1)}% (${utilizedRiders}/${riders.length})`);
  console.log(`Double assignments:    ${doubleAssignments}`);
  console.log(`Capacity violations:   ${capacityViolations}`);
  console.log(`Failed operations:     ${failedOps}`);

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
